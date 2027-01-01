import { validateImageBuffer, decodeBase64Image } from '../inbox.js'
import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { sha256Hex } from '../config.js'
import { session, normalize } from './session.js'
import { templates, concept, question, indexEntry, stem, link } from './templates.js'
import { studyTools, validate, checkStage } from './validation.js'

const same = (a, b) => normalize(a) === normalize(b)
const slug = (s) =>
  normalize(s)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || sha256Hex(s).slice(0, 10)
const safe = (name) =>
  name
    .replace(/[<>:"/\\|?*#^[\]]/g, '-')
    .trim()
    .replace(/[. ]+$/, '') || 'Topic'
const one = (paths) => {
  if (paths.length > 1) throw new Error('Ambiguous match. Check ' + paths.join(', '))
  return paths[0]
}

async function inventory(vault, folder = '') {
  const entries = []
  let offset = 0
  do {
    const page = await vault.inventory(folder, offset, 1000)
    entries.push(...page.entries)
    offset = page.next_offset
  } while (offset !== null)
  return entries
}

async function begin(vault, store, a) {
  if (!a.question) return store.find(a.study_id)
  if (a.study_id || !a.title) throw new Error('Start with a short title and no study_id')
  const all = await inventory(vault)
  const folders = all.filter((e) => e.type === 'folder').map((e) => e.path)
  const subjects = folders.filter((f) => /\/(?:weekly )?syllabus$/i.test(f)).map(posix.dirname)
  const subject = a.subject
    ? folders.find((f) => same(f, a.subject)) || one(folders.filter((f) => same(posix.basename(f), a.subject)))
    : one(subjects)
  if (!subject || /[#^|[\]]/.test(subject)) throw new Error('Choose a subject folder: ' + subjects.join(', '))
  const syllabus = folders.find(
    (f) => posix.dirname(f) === subject && /^(weekly )?syllabus$/i.test(posix.basename(f)),
  )
  const files = all.filter(
    (e) =>
      e.type === 'note' &&
      e.path.startsWith(subject + '/') &&
      (e.path.startsWith(syllabus + '/') || /\/(?:weekly )?syllabus\.md$/i.test(e.path)),
  )
  const terms = new Set(normalize(a.topic || a.question).match(/[\p{L}\d]{3,}/gu))
  const matches = []
  for (const file of files) {
    const { content } = await vault.read(file.path)
    let week = file.path.match(/week\s*(\d+)/i)?.[1]
    for (const line of content.split(/\r?\n/)) {
      week = line.match(/^#+\s*week\s*(\d+)/i)?.[1] || week
      const row = line.match(/^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/)
      if (!line.trim() || /^(\| *(ID |---)|#* *Week \d+ *$)/i.test(line)) continue
      const topic = row?.[2] || line.trim()
      const score = [...terms].filter((t) => normalize(topic).includes(t)).length
      matches.push({ path: file.path, week, id: row?.[1], topic: topic.slice(0, 300), score })
    }
  }
  matches.sort((a, b) => b.score - a.score)
  return store.start(a, subject, matches.slice(0, 8))
}

async function prepare(vault, s, a, reserved) {
  const entries = await inventory(vault, s.subject)
  const paths = entries.filter((e) => e.type === 'note').map((e) => e.path)
  const folder = (name) =>
    entries.find((e) => e.type === 'folder' && same(e.path.replace(/[-_]/g, ' '), s.subject + '/' + name))?.path ||
    s.subject + '/' + name
  const notes = new Map()
  async function read(path) {
    if (!notes.has(path)) notes.set(path, paths.includes(path) ? await vault.read(path) : { path, content: '' })
    return notes.get(path)
  }
  const template = await templates()
  const changes = new Map()
  // Never silently discard a second entry resolving to the same note.
  for (const key of ['concepts', 'basics', 'formulas', 'patterns']) {
    const names = (a[key] || []).map((item) => normalize(safe(item.name)))
    if (new Set(names).size !== names.length) throw new Error('Combine duplicate ' + key)
  }
  const questions = folder('Questions')
  if (!s.path || !paths.includes(s.path)) {
    const candidates = paths.filter(
      (p) => p.startsWith(questions + '/') || /^Q\d+/i.test(posix.basename(p)) || s.path,
    )
    const matches = []
    for (const p of candidates) {
      const { content } = await read(p)
      const intro = content.split(/^## /m)[0]
      const exam = [s.exam, s.year].filter(Boolean).join(' · ')
      if (
        (normalize(intro.split(/^\| \*\*Exam\*\*/m)[0].replace(/^# .*(?:\r?\n|$)/, ' ')) ===
          normalize(s.question) ||
          (s.qid && intro.startsWith('# ' + s.qid + ' | ') && normalize(intro).includes(normalize(s.question)))) &&
        (!exam || intro.includes('| **Exam** | ' + exam + ' |')) &&
        (!s.number || intro.includes('| **Original Q.NO.** | ' + s.number + ' |'))
      )
        matches.push(p)
    }
    const found = one(matches)
    if (s.versions[s.path] && !found) throw new Error('Locate the moved question before resuming: ' + s.path)
    if (found) {
      if (s.path && s.path !== found) delete s.versions[s.path]
      s.path = found
      s.qid =
        (await read(found)).content.match(/^# (Q\d+)\b/i)?.[1] || stem(posix.basename(found)).match(/^Q\d+/i)?.[0]
    }
    let n = 1
    while (reserved.includes(n) || paths.some((p) => Number(posix.basename(p).match(/^Q(\d+)\b/i)?.[1]) === n)) n++
    s.qid ||= 'Q' + String(n).padStart(3, '0')
    s.path ||= questions + '/' + s.qid + ' - ' + safe(s.title) + '.md'
  }
  if (paths.includes(s.path)) {
    const current = (await read(s.path)).content
    if (!normalize(current).includes(normalize(s.question)))
      throw new Error('Check original question at ' + s.path)
  }
  for (const kind of ['basics', 'concepts']) {
    const basic = kind === 'basics'
    const dir = folder(basic ? 'Basic Concepts' : 'Concepts')
    for (const item of a[kind] || []) {
      const match = s.syllabus.find((t) => same(t.topic, item.name) || (t.id && item.id && same(t.id, item.id)))
      const key = safe(item.name)
      const path =
        one(paths.filter((p) => posix.dirname(p) === dir && same(stem(posix.basename(p)), key))) ||
        dir + '/' + key + '.md'
      let ref = s[kind].find((r) => same(r.name, item.name))
      if (!ref) {
        ref = { name: item.name, path }
        s[kind].push(ref)
      }
      const old = (await read(ref.path)).content
      const prior = old.match(/^\| Week \| ID .*?\r?\n.*?\r?\n\| (.*?) \| (.*?) \|/m)
      ref.id ||= prior?.[2] || (!basic && match?.id) || item.id
      ref.week ||= prior?.[1] || (!basic && match?.week) || item.week
      if (ref.id && item.id && !same(ref.id, item.id)) throw new Error('Check concept ID for ' + item.name)
      changes.set(
        ref.path,
        concept(await template(basic ? 'basic-concepts' : 'concepts'), old, { ...item, ...ref }, basic, s),
      )
    }
  }
  if (a.basics?.length) {
    for (const ref of s.concepts) {
      if (changes.has(ref.path)) continue
      const old = (await read(ref.path)).content
      if (!old) throw new Error('Check course concept path: ' + ref.path)
      changes.set(ref.path, concept(await template('concepts'), old, ref, false, s))
    }
  }
  if (s.stage === 2 && s.earlyFormulas) {
    a.formulas = [
      ...(a.formulas || []),
      ...s.earlyFormulas.filter((f) => !a.formulas?.some((r) => same(r.name, f.name))),
    ]
    a.symbols ||= s.earlySymbols
  }
  const pending = []
  for (const kind of ['formulas', 'patterns']) {
    if (s.stage === 1 || !a[kind]?.length) continue
    const pattern = kind === 'patterns'
    const title = pattern ? 'Pattern' : 'Formula'
    const dir = folder(title + 's')
    const path =
      one(
        paths.filter(
          (p) =>
            [dir, s.subject].includes(posix.dirname(p)) &&
            [title + ' Index', title + 's', title].some((name) => same(stem(posix.basename(p)), name)),
        ),
      ) || dir + '/' + title + ' Index.md'
    const old = (await read(path)).content
    const used = new Set([...old.matchAll(/^\^([\w-]+)\s*$/gm)].map((m) => m[1]))
    const ids = new Set([...old.matchAll(/^\| (P\d+) \|/gm)].map((m) => m[1]))
    for (const item of a[kind] || []) {
      let ref = s[kind].find((r) => same(r.name, item.name))
      if (!ref) {
        const groups = old.split(/\r?\n---\r?\n/)
        const existing = one(
          groups.filter((g) => {
            const row = g.match(/^\| .*?\*\*(.*?)\*\* .*$/m)
            if (!row) return false
            const detail = g.match(/^> \| Recognition .*\r?\n.*\r?\n> \| .*? \| (.*?) \|/m)
            return (
              same(row[1], item.name) ||
              (pattern
                ? detail && same(detail[1], item.method)
                : row[0].includes(' | $' + item.latex + '$ |') &&
                  item.conditions &&
                  g.includes('> | ' + item.conditions + ' |'))
            )
          }),
        )
        let anchor = existing?.match(/^\^([\w-]+)\s*$/m)?.[1]
        if (existing && !anchor) throw new Error('Missing index anchor for ' + item.name)
        if (!anchor) {
          const base = title.toLowerCase() + '-' + slug(item.name)
          anchor = base
          for (let n = 2; used.has(anchor); n++) anchor = base + '-' + n
        }
        used.add(anchor)
        ref = { name: item.name, path, anchor }
        if (pattern) {
          let n = 1
          while (ids.has('P' + String(n).padStart(3, '0'))) n++
          ref.id = existing?.match(/^\| (P\d+) \|/m)?.[1] || 'P' + String(n).padStart(3, '0')
          ids.add(ref.id)
        }
        s[kind].push(ref)
      }
      pending.push({ kind, item: { ...item, ...ref } })
    }
  }
  for (const { kind, item } of pending) {
    const old = changes.get(item.path) ?? (await read(item.path)).content
    changes.set(item.path, indexEntry(await template(kind), old, item, kind, s))
  }
  // A correction may add a formula after the pattern was already saved, or vice versa.
  if (s.stage === 3) {
    for (const kind of ['formulas', 'patterns']) {
      if (!a[kind === 'patterns' ? 'formulas' : 'patterns']?.length) continue
      for (const item of s[kind]) {
        if (pending.some((p) => p.kind === kind && p.item.anchor === item.anchor)) continue
        const old = changes.get(item.path) ?? (await read(item.path)).content
        if (!old.includes('\n^' + item.anchor)) throw new Error('Check existing index: ' + item.path)
        changes.set(item.path, indexEntry(await template(kind), old, item, kind, s))
      }
    }
  }
  const original = (await read(s.path)).content
  changes.set(s.path, question(await template('questions'), original, a, s))
  return { changes, notes }
}

async function verify(vault, s, changes) {
  const saved = new Map()
  for (const path of new Set([...Object.keys(s.versions), ...changes.keys()])) {
    if (
      path !== s.path &&
      ![...s.concepts, ...s.basics, ...s.formulas, ...s.patterns].some((r) => r.path === path)
    )
      continue
    const note = await vault.read(path)
    if (changes.has(path) && note.version !== s.versions[path]) throw new Error('Version changed: ' + path)
    s.versions[path] = note.version
    saved.set(path, note.content)
  }
  inspect(s, saved)
}

function inspect(s, saved) {
  const text = saved.get(s.path)
  const parts = text.split(/(?=^## \d\d )/m)
  if (
    parts.length !== 13 ||
    parts.slice(1).some((p, i) => !p.startsWith('## ' + String(i + 1).padStart(2, '0') + ' ')) ||
    !text.includes(s.qid) ||
    !text.includes('| **Exam** |')
  )
    throw new Error('Check question sections and ID')
  for (const r of [...s.concepts, ...s.basics, ...s.formulas, ...s.patterns]) {
    const note = saved.get(r.path)
    const target = stem(r.path) + (r.anchor ? '#^' + r.anchor : '')
    const group = r.anchor
      ? note?.split(/\r?\n---\r?\n/).find((g) => g.split(/\r?\n/).includes('^' + r.anchor))
      : note
    if (
      !text.includes('[[' + target + '\\|') ||
      !group?.includes(link(s.path, s.qid)) ||
      (r.anchor && (group.match(/^> \| --- \| --- \|/gm)?.length !== 2 || !group.includes('| Questions |')))
    ) {
      throw new Error('Check links or tables in ' + r.path)
    }
  }
  if ((s.practice || parts[11].includes('### Practice question')) && !parts[11].includes('> [!check]-'))
    throw new Error('Check hidden practice answer')
}

async function commit(vault, inbox, store, s, a) {
  const { changes, notes } = await prepare(vault, s, a, store.reserved(s.subject))
  const written = []
  let bytes
  if (a.screenshot) {
    const image = a.screenshot
    bytes = image.inbox_id ? (await inbox.readBytes(image.inbox_id)).bytes : decodeBase64Image(image.base64)
    const info = validateImageBuffer(bytes, image.name)
    if (image.storage === 'file' && !image.name) image.name = s.qid + '-screenshot.' + info.ext
  }
  const preview = changes.get(s.path)
  if (a.practice && normalize(a.practice) === normalize(s.question)) throw new Error('Change the practice values')
  if (a.symbols?.length && !a.formulas?.length) throw new Error('Include the formula for these symbols')
  if (a.practice && (!preview.includes(a.practice) || !preview.includes('> [!check]-')))
    throw new Error('Keep the existing practice question')
  if (a.difficulties?.length && !preview.includes('### Personal test'))
    throw new Error('Missing personal test table')
  for (const [path, content] of changes) {
    await vault.resolve(path)
    if (!content.trim()) throw new Error('Empty note: ' + path)
  }
  const planned = new Map(changes)
  for (const ref of [...s.basics, ...s.concepts, ...s.formulas, ...s.patterns]) {
    if (!planned.has(ref.path)) planned.set(ref.path, (await vault.read(ref.path)).content)
  }
  inspect(s, planned)
  for (const [path, content] of changes) {
    const prior = notes.get(path)
    let result = prior
    if (prior.content !== content) {
      result = prior.version
        ? await vault.updateUnlocked(path, content, prior.version)
        : await vault.createUnlocked(path, content)
      written.push(path)
    }
    if (s.versions[path] !== result.version) {
      s.versions[path] = result.version
      await store.save()
    }
  }
  if (a.screenshot) {
    const { name, storage } = a.screenshot
    const anchor = '## 01 Original question and screenshot'
    const result = await vault.imageUnlocked(name, s.path, s.versions[s.path], {
      bytes,
      storage,
      insert_after: anchor,
    })
    if (!result.content.split(anchor)[1]?.trimStart().startsWith(result.embed))
      throw new Error('Check screenshot placement')
    if (result.embedAdded && !written.includes(s.path)) written.push(s.path)
    s.versions[s.path] = result.version
    await store.save()
  }
  await verify(vault, s, changes)
  if (s.stage === 1 && a.formulas) {
    s.earlyFormulas = a.formulas
    s.earlySymbols = a.symbols
  } else if (s.stage > 1) {
    delete s.earlyFormulas
    delete s.earlySymbols
  }
  return written
}

export async function study(name, a, { vault, inbox, client, conversation }) {
  const spec = studyTools.find((t) => t.name === name)
  validate(a, { ...spec, type: 'object' })
  return vault.locked(async () => {
    const store = await session(vault, client, conversation)
    if (name === 'study_context') return store.response(await begin(vault, store, a), a.reload)
    const s = store.find(a.study_id)
    const prior = s.receipts.find((r) => r.ticket === a.ticket)
    if (prior)
      return {
        ...prior,
        verified: true,
        replayed: true,
        study_id: s.id,
        path: s.path,
        stage: s.stage > 3 ? 'complete' : s.stage,
        resume: 'Call study_context to resume. Do not submit this instruction again.',
      }
    if (s.ticket !== a.ticket || s.stage > 3) throw new Error('Resume the current study stage first')
    checkStage(s.stage, a, s.practice)
    let written
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        written = await commit(vault, inbox, store, s, a)
        break
      } catch (error) {
        if (!attempt && /Version conflict|Version changed/.test(error.message)) continue
        throw new Error(
          error.message +
            '. Still at stage ' +
            s.stage +
            '. Recorded paths: ' +
            Object.keys(s.versions).join(', '),
        )
      }
    }
    s.practice ||= !!a.practice
    s.receipts.push({ ticket: a.ticket, saved_stage: s.stage, written })
    s.stage++
    s.ticket = s.stage <= 3 ? randomUUID() : undefined
    const result = await store.response(s, false, a.pause)
    if (a.screenshot?.inbox_id) await inbox.remove(a.screenshot.inbox_id).catch(() => {})
    return { ...result, verified: true, written }
  })
}
