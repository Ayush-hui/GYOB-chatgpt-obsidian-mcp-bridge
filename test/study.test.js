import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { start, TOOLS } from '../src/server.js'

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
  basics: [
    { name: 'Addition', meaning: 'Combine', example: '2+3=5', purpose: 'Find total', memory: 'Put together' },
  ],
  concepts: [
    {
      name: 'Mean',
      meaning: 'Equal share',
      rule: 'Total divided by count',
      clues: 'mean',
      example2: '2 and 6 give 4',
      prerequisites: ['Addition'],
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
      concept: 'Mean',
      symbols: [{ symbol: 'n', pronunciation: 'en', meaning: 'Count' }],
      latex: '\\frac{S}{n}',
      reading: 'Sum over count',
      use: 'Mean',
      conditions: 'Positive count',
      limits: 'Empty list',
    },
  ],

  patterns: [
    {
      name: 'Equal share',
      recognition: 'Mean',
      method: 'Add and divide',

      variation: 'If three scores average five, what is their total?',

      variant: 'Find the mean of three scores 1, 2 and 3.',
    },
  ],
  reasoning: 'There are two numbers, so split the total into two equal parts.',
  steps: ['Add to get 6', 'Divide by 2'],
  answer: '3',
  check: '3 times 2 is 6',
  memory: 'Share',
  shortcut: 'Midpoint for two',
  mistakes: 'Wrong count',
}
const practiceFields = {
  practice: 'Find the mean of 4 and 6.',
  checked_answer: '10/2 = 5',
}
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII='
const save = (s, fields) => ({ study_id: s.study_id, ticket: s.ticket, instruction: 'Done', ...fields })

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
  async function call(args, chat = 'chat', tool) {
    const params = {
      name: tool || (args.ticket ? 'save_study' : 'study_context'),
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
  async function deliveries() {
    const html = await (await fetch(server.bridge.getLocalUrl())).text()
    return JSON.parse(html.match(/const snapshot = (.*)/)[1]).events.filter(e => e.skill)
  }
  return { call, restart, vault: await restart(), deliveries }
}

test('study over authenticated MCP: isolated chats, restart, retry, personal edits, moved screenshot and completion', async (t) => {
  const { call, restart, vault, deliveries } = await fixture(t)
  const s = await call(startArgs)
  assert.match(s.skill, /Understand/)
  assert.equal(s.syllabus[0].id, 'W3.01')
  assert.ok((await call({})).skill)
  assert.ok((await call({ reload: true })).skill)
  await assert.rejects(call({ study_id: s.study_id }, 'other'), /valid study_id/)
  assert.ok((await call(startArgs, 'other')).skill)
  await assert.rejects(call(save(s, { ...first, answer: '3' })), /Stay at concepts/)
  const args = save(s, { ...first, screenshot: { base64: png } })
  const solve = await call(args)
  assert.equal(solve.stage, 2)
  assert.match(solve.skill, /Solve/)
  const observed = await deliveries()
  assert.equal(observed[0].skill, 'gyob-concepts')
  assert.equal(observed.at(-1).tool, 'save_study')
  assert.equal(observed.at(-1).skill, 'gyob-solution')
  assert.deepEqual(solve.written, [])
  assert.equal(solve.path, undefined)
  await restart()
  assert.equal((await call(args)).replayed, true)
  assert.equal((await call({})).stage, 2)
  await assert.rejects(
    call(save(solve, { ...second, formulas: [{ ...second.formulas[0], reading: second.formulas[0].latex }] })),
    /in words/,
  )
  const practice = await call(save(solve, second))
  const q = await vault.read(practice.path, true)
  assert.match(q.content, /screenshot\n\n!\[image\]\(data:image\/png/)
  assert.match(q.content, /W3\.01/)
  assert.doesNotMatch(q.content, /### Practice question/)
  await vault.append(practice.path, 'Keep my edits', q.version)
  await vault.move(practice.path, 'Stats/Reviewed.md')
  assert.equal(practice.stage, 3)
  assert.match(practice.skill, /Test myself/)
  const done = await call(
    save(practice, {
      ...practiceFields,
      notes: 'My shortcut',
      difficulties: [{ id: 'count', difficulty: 'Count', test: 'How many?' }],
    }),
  )
  assert.equal(done.stage, 'complete')
  const final = (await vault.read(done.path, true)).content
  assert.match(final, /Keep my edits/)
  assert.match(final, /My shortcut/)
  assert.match(final, /\| Count \| How many\? <!-- difficulty-/)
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
      action: 'early',
      instruction: 'save only',
      screenshot: { base64: png, storage: 'file' },
    }),
  )
  assert.match((await vault.read(solve.path)).content, /!\[\[Q001-screenshot.png\]\]/)
  const { formulas, ...solution } = second
  const advance = await call(save(solve, first))
  const update = vault.updateUnlocked.bind(vault)
  let once = true
  vault.updateUnlocked = async (p, c, v) => {
    if (once && p === solve.path) {
      once = false
      await update(p, (await vault.read(p)).content + '\nPersonal edit\n', v)
    }
    return update(p, c, v)
  }
  const testStage = await call(save(advance, { ...solution, pause: true }))
  assert.equal(testStage.stage, 3)
  assert.ok(!testStage.skill)
  assert.equal((await call({})).practice_saved, false)
  const done = await call(save(testStage, practiceFields))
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
  await assert.rejects(call(save(s, { ...first, action: 'early', instruction: 'save only' })), /interrupted/)
  vault.createUnlocked = create
  assert.equal((await call({})).stage, 1)
  const solve = await call(save(s, { ...first, pause: true, action: 'early', instruction: 'save only' }))
  assert.equal(solve.skill, undefined)
  assert.deepEqual(solve.written, [solve.path])
  assert.ok((await call({})).skill)
  const test = await call(save(await call(save(solve, first)), second))
  await call(save(test, practiceFields))
  const next = await call({ ...startArgs, number: '2', question: 'Find the mean of 3 and 5.' })
  assert.ok(next.skill)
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

test('Maths 2 question 3: complete weeks, private checkpoints, two writes and independent formula links', async (t) => {
  const { vault, call, restart } = await fixture(t)
  const folder = 'Mathematics/Weekly Syllabus/'
  await vault.create(
    folder + 'Week 1.md',
    '| W1.05 | Matrices and their order |\n| W1.09 | Matrix multiplication |',
  )
  await vault.create(
    folder + 'Week 2.md',
    '| W2.12 | Pivot and free variables |\n| W2.16 | Consistency |\n| W2.17 | Solution count |\nCheck for contradictions first.',
  )
  await vault.create(folder + 'Week 10.md', '| W10.01 | Other |')
  await vault.create('Mathematics/Formulas/formulas-bundle.md', '# Formula Index\n')
  await vault.create('Mathematics/Patterns/pattern-bundle.md', '# Pattern Index\n')
  const question = String.raw`Question 3 / 13, 1 mark. Let
$$
B=\begin{bmatrix}1&0\\0&1\\-1&0\end{bmatrix}
$$
and
$$
C=\begin{bmatrix}0&0\\-1&2\end{bmatrix}
$$
Which of the following options are true for a matrix A, such that AB=C?
A. Such a matrix does not exist.
B. There is a unique matrix A satisfying this property.
C. There are infinitely many such matrices.
D. A should be a 2 × 3 matrix.
E. A should be a 3 × 2 matrix.`
  const request = {
    subject: 'Maths 2',
    title: 'Matrix equation',
    weeks: [1, 2],
    number: '3',
    question: question.replace(/\$\$([\s\S]*?)\$\$/g, (_, math) => '\\[' + math + '\\]'),
    has_screenshot: true,
    attachment: { download_url: 'http://127.0.0.1:8765/private', file_id: 'image-3' },
  }
  const s = await call(request)
  assert.match(s.image, /Missing/)
  assert.match(s.question, /\$\$\nB=\\begin/)
  assert.equal(s.syllabus_pages.length, 2)
  assert.match(s.syllabus_pages[1].content, /contradictions/)
  assert.equal(s.other_topics[0].id, 'W10.01')
  await assert.rejects(call({ ...request, question: question + ' changed' }), /Resume/)
  for (const instruction of ['not done', 'are we done?', 'do not save', '“Done”', 'Done with practice']) {
    await assert.rejects(call(save(s, { instruction })))
  }
  const multiplication = {
    name: 'Matrix multiplication',
    id: 'W1.09',
    meaning: 'Pair a row with a column and add their products.',
    rule: 'Each row entry needs a partner in the column.',
    example: '2 times 3 plus 1 times 4 gives 10.',
    example2: '5 times 1 plus 4 times negative 1 gives 1.',
    clues: 'The product AB is given.',
    memory: 'Pair, multiply, add.',
    prerequisites: ['Negative numbers'],
  }
  const free = {
    name: 'Pivot and free variables',
    id: 'W2.12',
    meaning: 'Once c is chosen, a must equal it.',
    rule: 'Count choices, not changing letters.',
    example: 'If c is 6, a must be 6.',
    example2: 'If f is 2, d must be 1.',
    memory: 'A free variable is a decision.',
    clues: 'How many matrices work?',
  }
  const lesson = {
    given: 'B and C are known.',
    asked: 'Find the size and number of possible A matrices.',
    clues: 'AB=C',
    why: 'Every entry of the product must match C.',
    concepts: [multiplication, free],
    basics: [
      {
        name: 'Negative numbers',
        meaning: 'Multiplying by negative one reverses the sign.',
        purpose: 'The first column ends in minus one.',
        example: '3 times negative one gives negative three.',
        memory: 'Reverse the sign.',
      },
    ],
    screenshot: { base64: png },
  }
  await call(save(s, { ...lesson, action: 'draft' }))
  await restart()
  assert.equal((await call({ study_id: s.study_id })).draft.concepts[1].meaning, free.meaning)
  const solve = await call(save(s, { instruction: 'Done with concepts' }))
  assert.deepEqual(solve.written, [])
  assert.equal(
    (await vault.inventory('Mathematics')).entries.some((e) => e.path.includes('Questions')),
    false,
  )
  const product = {
    name: 'Row by column',
    concept: 'W1.09',
    latex: 'c_{ij}=\\sum_{k=1}^n a_{ik}b_{kj}',
    reading: 'C sub i j equals the sum as k goes from one to n of A sub i k times B sub k j.',
    use: 'Find each entry of AB.',
    conditions: 'The columns of A must equal the rows of B in count.',
    limits: 'Different counts leave an entry without a partner.',
    symbols: [{ symbol: '$\\sum$', pronunciation: 'sigma', meaning: 'Add the products.' }],
  }
  const rank = {
    name: 'Independent choices',
    concept: 'W2.12',
    latex: 'u-r',
    reading: 'The number of unknowns minus the rank.',
    use: 'Count the choices after checking consistency.',
    conditions: 'All equations can hold together.',
    limits: 'Contradictory equations have no solution.',
    symbols: [{ symbol: 'u', pronunciation: 'you', meaning: 'Number of unknowns' }],
  }
  const pattern = {
    name: 'Missing left factor',
    recognition: 'B and C are known. Which matrices A can give C?',
    method:
      'Match sizes, multiply each row by each column, check contradictions, then count independent choices.',
    variation: 'If B is the identity of order two and C has one row (3,4), is A unique?',
    variant: 'If B has one row (1,2) and C has one row (3,t), which t makes AB=C possible?',
  }
  const solution = {
    reasoning: 'Choose c as 6. Then a must be 6 too. Choosing f remains a separate decision.',
    formulas: [product, rank],
    patterns: [pattern],
    steps: [
      'B has three rows and C has two rows, so A needs two rows of three entries.',
      '$a(1)+b(0)+c(-1)=a-c=0$ so a equals c.',
      '$a(0)+b(1)+c(0)=b=0$.',
      '$d(1)+e(0)+f(-1)=d-f=-1$ so d equals f minus one.',
      '$d(0)+e(1)+f(0)=e=2$.',
      'Choose c and f independently. Each pair fixes a and d.',
    ],
    answer: 'C and D. Infinitely many matrices of size two by three.',
    check: 'For all real c and f, c minus c is zero and f minus one minus f is negative one.',
    memory: 'Match, multiply, compare.',
    shortcut: 'Zeros remove terms.',
    mistakes: 'Check consistency before counting choices.',
  }
  await assert.rejects(call(save(solve, { ...solution, instruction: 'Done with concepts' })), /active stage/)
  await assert.rejects(
    call(save(solve, { ...solution, patterns: [{ ...pattern, similar: 'P001' }] })),
    /another saved/,
  )
  const retained = await call({ study_id: solve.study_id })
  assert.equal(retained.stage, 2)
  assert.deepEqual(retained.draft.steps, solution.steps)
  assert.equal(retained.draft.instruction, undefined)
  await assert.rejects(call(save(solve, { patterns: [pattern], instruction: 'Do not save' })), /direct finish/)
  const practice = await call(save(solve, { patterns: [pattern] }))
  assert.equal(practice.written.length, 6)
  const text = (await vault.read(practice.path, true)).content
  assert.ok(text.includes(s.question))
  assert.match(text, /1<br>2/)
  assert.ok(text.includes(solution.reasoning))
  assert.equal(text.match(/sigma/g).length, 1)
  assert.ok(text.includes(solution.steps[3]))
  assert.match(
    (await vault.read('Mathematics/Formulas/formulas-bundle.md')).content,
    /Independent choices.*W2\.12/,
  )
  const index = (await vault.read('Mathematics/Patterns/pattern-bundle.md')).content
  assert.match(index, /> \|  \| If B/)
  const difficulty = {
    id: 'choice',
    difficulty: 'Both a and c change.',
    test: 'Can you pick a after choosing c?',
  }
  const finish = save(practice, {
    difficulties: [difficulty, difficulty],
    practice: 'Keep B and replace C with rows (3,4) and (2,5). Which of A through E hold?',
    checked_answer: 'C and D. The two free choices remain.',
    feedback: 'Correct.',
  })
  const done = await call(finish)
  assert.deepEqual(done.written, [practice.path])
  assert.equal((await call(finish)).replayed, true)
  const saved = (await vault.read(done.path, true)).content
  assert.equal(saved.match(/Can you pick/g).length, 1)
  assert.match(saved, /> \[!check\]-/)
  assert.equal((await vault.read('Mathematics/Patterns/pattern-bundle.md')).content, index)
})

test('chat file inputs support private capture, later lesson saves and ordinary image writes', async (t) => {
  for (const name of ['study_context', 'save_study', 'image']) {
    const tool = TOOLS.find((item) => item.name === name)
    assert.deepEqual(tool._meta['openai/fileParams'], ['attachment'])
    const schema = tool.inputSchema.properties.attachment
    assert.deepEqual(Object.keys(schema.properties).sort(), ['download_url', 'file_id', 'file_name', 'mime_type'])
    assert.deepEqual(schema.required, ['download_url', 'file_id'])
  }
  const { call, vault, restart } = await fixture(t)
  const attachment = {
    download_url: 'https://oaisdmntprindiasocentral.blob.core.windows.net/question?sig=private',
    file_id: 'file-1', file_name: 'question.png', mime_type: 'image/png',
  }
  const regional = { ...attachment, download_url: attachment.download_url.replace('indiasocentral', 'centralindia') }
  const original = globalThis.fetch
  let downloads = 0
  t.mock.method(globalThis, 'fetch', (url, opts) => {
    if (![attachment.download_url, regional.download_url].includes(String(url))) return original(url, opts)
    assert.equal(opts.redirect, 'error')
    downloads++
    return new Response(Buffer.from(png, 'base64'))
  })
  const s = await call({ ...startArgs, attachment })
  assert.match(s.image, /Held privately/)
  assert.doesNotMatch(JSON.stringify(s), /sig=|iVBOR/)
  const supplement = 'Use the table in part one. Complete the blank: total = ___ times count. Enter a number only.'
  await call(save(s, { action: 'draft', data: supplement }))
  const solve = await call(save(s, first))
  assert.deepEqual(solve.written, [])
  await restart()
  await assert.rejects(call(save(solve, { ...second, screenshot: { base64: png, inbox_id: 'bad' } })), /one image source/)
  await assert.rejects(call(save(solve, { ...second, screenshot: { inbox_id: 'bad' } })), /inbox_id/)
  const { reasoning, ...withoutRepeat } = second
  const bad = { ...second.formulas[0] }
  delete bad.symbols
  await assert.rejects(call(save(solve, { ...withoutRepeat, formulas: [bad] })), /symbols/)
  await restart()
  const resumed = await call({ study_id: s.study_id })
  assert.match(resumed.image, /Held privately/)
  assert.deepEqual(resumed.draft.steps, second.steps)
  await assert.rejects(call(save(solve, {})), /corrected formulas/)
  const lesson = await call(save(solve, { formulas: second.formulas }))
  const note = await vault.read(lesson.path, true)
  assert.equal(note.content.split('## 02')[0].split(supplement).length, 2)
  assert.ok(note.content.includes(png))
  assert.ok(note.content.includes(first.concepts[0].example))
  assert.ok(!note.content.includes(reasoning))
  assert.equal(downloads, 1)
  const next = await call({ ...startArgs, number: '2', title: 'Another mean', has_screenshot: true })
  const later = await call(save(next, first))
  const saved = await call(save(later, { ...second, attachment: regional }))
  assert.ok((await vault.read(saved.path, true)).content.includes(png))
  await call(save(later, { ...second, attachment }))
  assert.equal(downloads, 2)
  const args = { note: lesson.path, expected_version: note.version, attachment }
  await assert.rejects(call({ ...args, base64: png }, 'chat', 'image'), /one image source/)
  await assert.rejects(call({ ...args, attachment: { ...attachment, download_url: 'https://localhost/private' } }, 'chat', 'image'), /Image unavailable/)
  await call(args, 'chat', 'image')
  assert.equal(downloads, 3)
  assert.equal((await vault.inventory()).entries.filter(e => e.type === 'attachment').length, 0)
})

test('course aliases, later weeks and a formula-free proof survive resume', async (t) => {
  const { vault, call } = await fixture(t)
  for (const week of [1, 7, 11]) {
    await vault.create('Stats/Weekly Syllabus/Week ' + week + '.md', '| W' + week + '.01 | Topic ' + week + ' |')
  }
  const s = await call({ ...startArgs, subject: 'Stats 2' })
  assert.equal(s.subject, 'Stats')
  assert.deepEqual(s.syllabus_pages, [])
  assert.equal(s.syllabus.at(-1).id, 'W11.01')
  const selected = await call({ study_id: s.study_id, weeks: [11] })
  assert.equal(selected.ticket, s.ticket)
  assert.equal(selected.syllabus_pages.length, 1)
  assert.equal(selected.syllabus[0].id, 'W11.01')
  assert.ok(selected.other_topics.some((x) => x.id === 'W3.01'))
  await vault.create('Logic/Syllabus.md', '| W7.01 | Proof |\n| W9.01 | Counterexamples |')
  const q = await call({
    subject: 'Logic', weeks: [9], title: 'Universal claims', question: String.raw`Are all odd integers \(n>1\) prime?`,
  }, 'proof')
  assert.deepEqual(q.syllabus.map((x) => x.id), ['W9.01'])
  assert.doesNotMatch(q.syllabus_pages[0].content, /W7/)
  assert.match(q.question, /\$n>1\$/)
  const idea = {
    name: 'Counterexamples', prerequisites: ['W7.01'], meaning: 'One failure disproves a universal claim.',
    rule: 'Check the premise and show the conclusion fails.', clues: 'All', memory: 'One exception is enough.',
    example: String.raw`All primes are odd fails because \(2\) is prime and even.`,
    example2: 'All rectangles are squares fails for a rectangle measuring two by three.',
  }
  const facts = { given: 'Odd integers', asked: 'Must they be prime?', clues: 'All', why: idea.rule }
  await assert.rejects(call(save(q, { ...facts, concepts: [{ ...idea, example2: idea.example.toUpperCase() }] }), 'proof'), /different worked/)
  await call(save(q, { ...facts, concepts: [idea], basics: first.basics, action: 'draft' }), 'proof')
  await call(save(q, { basics: [], action: 'draft' }), 'proof')
  const resumed = await call({ study_id: q.study_id }, 'proof')
  assert.deepEqual(resumed.draft.basics, [])
  assert.match(resumed.draft.concepts[0].example, /\$2\$/)
  const solve = await call(save(q, {}), 'proof')
  const lesson = {
    steps: ['Nine is odd.', 'Three times three is nine, so nine has a proper factor.'],
    answer: 'No.', check: 'Nine satisfies the premise and fails the conclusion.',
    memory: idea.memory, shortcut: 'Look for a small exception.', mistakes: 'One success cannot prove all.',
    patterns: [{ name: 'Disprove all', recognition: 'A claim covers every case.', method: idea.rule,
      variation: 'Is every multiple of three also even?', variant: 'Is every rectangle also a square?' }],
  }
  const labels = { ...lesson.patterns[0], recognition: 'Universal, counterexample, a single exception to a claim' }

  const incomplete = { ...lesson.patterns[0], variant: 'Different examples using a longer list of similar assertions.' }
  await assert.rejects(call(save(solve, { ...lesson, patterns: [incomplete] }), 'proof'), /direct question/)
  for (const variant of ['Find.', 'What?', 'Find the answer.', 'Calculate the result.', 'Use different numbers in the original question.']) {
    await assert.rejects(call(save(solve, { patterns: [{ ...incomplete, variant }] }), 'proof'), /direct question/)
  }
  const result = await call(save(solve, { patterns: [labels] }), 'proof')
  const index = (await vault.read('Logic/Patterns/Pattern Index.md')).content
  assert.ok(index.includes(labels.recognition + '. ' + facts.why))
  assert.match((await vault.read(result.path)).content, /proper factor/)
  assert.match((await vault.read('Logic/Concepts/Counterexamples.md')).content, /W7.01 · Proof/)
  assert.equal(result.written.includes('Logic/Concepts/Proof.md'), false)
})

test('standalone tasks need substance without a fixed list of verbs', async () => {
  const { checkLesson } = await import('../src/study/validation.js')
  const pattern = { ...second.patterns[0], variation: 'Integrate x² from 0 to 1.', variant: 'Differentiate x³ at x=2.' }
  assert.doesNotThrow(() => checkLesson(2, { ...second, patterns: [pattern] }))
  pattern.variant = 'Prove every prime greater than two is odd'
  assert.doesNotThrow(() => checkLesson(2, { ...second, patterns: [pattern] }))
})

test('a repeated course topic needs its exact week ID before writing', async (t) => {
  const { vault, call } = await fixture(t)
  await vault.create('Stats/Weekly Syllabus/Week 9.md', '| W9.02 | Mean |')
  const solve = await call(save(await call(startArgs), first))
  const concepts = ['W3.01', 'W9.02'].map((id) => ({ ...first.concepts[0], id }))
  await assert.rejects(call(save(solve, { ...second, concepts })), /distinct names/)
  assert.equal((await call({ study_id: solve.study_id })).draft.concepts[0].id, undefined)
  await assert.rejects(call(save(solve, second)), /exact syllabus ID/)
  const done = await call(save(solve, { concepts: [{ ...first.concepts[0], id: 'W9.02' }] }))
  assert.match((await vault.read(done.path)).content, /W9.02/)
})
