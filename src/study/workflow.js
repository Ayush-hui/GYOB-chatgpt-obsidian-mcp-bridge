import { validateImageBuffer, decodeBase64Image } from '../inbox.js'
import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { attachmentBase64 } from '../attachment.js'
import { sha256Hex } from '../config.js'
import { session, normalize } from './session.js'
import { templates, concept, question, indexEntry, stem, link } from './templates.js'
import { studyTools, validate, checkStage, checkLesson } from './validation.js'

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

const pageCache = new Map()

async function begin(vault, store, a) {
  const current = a.question ? null : store.find(a.study_id)
  if (current && !a.weeks) return current
  if (current) a.subject = current.subject
  if (!current && (a.study_id || !a.title)) throw new Error('Start with a short title and no study_id')
  const all = await inventory(vault)
  const folders = all.filter((e) => e.type === 'folder').map((e) => e.path)
  const subjects = folders.filter((f) => /\/(?:weekly )?syllabus$/i.test(f)).map(posix.dirname)
  if (a.subject && !folders.some((f) => same(posix.basename(f), a.subject))) {
    const aliases = [
      [/^math(?:s|ematics)?\s*(?:2|ii)$/i, /^(maths?|mathematics)$/i],
      [/^stat(?:s|istics)?\s*(?:2|ii)$/i, /^(stats|statistics)$/i],
    ]
    const alias = aliases.find(([course]) => course.test(a.subject))?.[1]
    if (alias) a.subject = one(subjects.filter((f) => alias.test(posix.basename(f)))) || a.subject
  }
  const subject = a.subject
    ? folders.find((f) => same(f, a.subject)) ||
      one(folders.filter((f) => same(posix.basename(f), a.subject)))
    : one(subjects)
  if (!subject || /[#^|[\]]/.test(subject)) throw new Error('Choose a subject folder: ' + subjects.join(', '))
  const weeks = a.weeks || []
  const syllabus = folders.find(
    (f) => posix.dirname(f) === subject && /^(weekly )?syllabus$/i.test(posix.basename(f)),
  )
  const files = all.filter(
    (e) =>
      e.type === 'note' &&
      e.path.startsWith(subject + '/') &&
      (e.path.startsWith(syllabus + '/') || /\/(?:weekly )?syllabus\.md$/i.test(e.path)),
  )
  const matches = []
  const index = []
  const pages = []
  for (const file of files.sort((x, y) => x.path.localeCompare(y.path, 'en', { numeric: true }))) {
    const { content, version } = await vault.read(file.path)
    let week = file.path.match(/week\s*(\d+)/i)?.[1]
    const cacheKey = file.path + ':' + version
    if (!pageCache.has(cacheKey)) {
      if (pageCache.size >= 64) pageCache.delete(pageCache.keys().next().value)
      pageCache.set(cacheKey, content.split(/\r?\n/))
    }
    const selected = []
    for (const line of pageCache.get(cacheKey)) {
      week = line.match(/^#+\s*week\s*(\d+)/i)?.[1] || week
      const row = line.match(/^\|\s*(W\d+\.\d+)\s*\|\s*([^|]+?)\s*\|/i)
      const rowWeek = row ? row[1].slice(1).split('.')[0] : week
      const active = !rowWeek || !weeks.length || weeks.includes(Number(rowWeek))
      if (active) selected.push(line)
      if (row) (active ? matches : index).push({ week: rowWeek, id: row[1], topic: row[2] })
    }
    if (selected.length) pages.push({ path: file.path, content: selected.join('\n') })
  }
  const s = current || store.start(a, subject, matches)
  s.syllabus = matches
  // Keep large courses compact. Unindexed pages are the only source for their topics.
  s.pages = !weeks.length && pages.length > 3
    ? pages.filter((p) => !/^\|\s*W\d+\.\d+\s*\|/im.test(p.content))
    : pages
  s.index = index
  return s
}

async function prepare(vault, s, a, reserved) {
  const entries = await inventory(vault, s.subject)
  const paths = entries.filter((e) => e.type === 'note').map((e) => e.path)
  const folder = (name) =>
    entries.find((e) => e.type === 'folder' && same(e.path.replace(/[-_]/g, ' '), s.subject + '/' + name))
      ?.path || s.subject + '/' + name
  const notes = new Map()
  async function read(path) {
    if (!notes.has(path))
      notes.set(path, paths.includes(path) ? await vault.read(path) : { path, content: '' })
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
      const original = content.split(/^## 01 .*\r?$/m)[1]?.split(/^## 02 /m)[0] || ''
      const legacy = intro.split(/^\| \*\*Exam\*\*/m)[0].replace(/^# .*(?:\r?\n|$)/, ' ')
      const fingerprint = '<!-- gyob-source-' + sha256Hex(normalize(s.question)) + ' -->'
      if (
        (!s.qid || intro.startsWith('# ' + s.qid + ' | ')) &&
        (original.includes(fingerprint) ||
          normalize(original) === normalize(s.question) ||
          same(legacy, s.question)) &&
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
        (await read(found)).content.match(/^# (Q\d+)\b/i)?.[1] ||
        stem(posix.basename(found)).match(/^Q\d+/i)?.[0]
    }
    let n = 1
    while (
      reserved.includes(n) ||
      paths.some((p) => Number(posix.basename(p).match(/^Q(\d+)\b/i)?.[1]) === n)
    )
      n++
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
      const topics = [...s.syllabus, ...(s.index || [])]
      const matches = basic ? [] : topics.filter((t) => item.id ? same(t.id, item.id) : same(t.topic, item.name))
      if (matches.length > 1) throw new Error('Use the exact syllabus ID for ' + item.name)
      const [match] = matches
      if (!basic && topics.length && !match) throw new Error('Choose a real syllabus ID for ' + item.name)
      if (!basic && item.week && match?.week && item.week.replace(/^week\s*/i, '') !== match.week)
        throw new Error('Check week for ' + item.name)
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
      ref.prerequisites = item.prerequisites || ref.prerequisites
      if (basic)
        changes.set(ref.path, concept(await template('basic-concepts'), old, { ...item, ...ref }, true, s))
    }
  }
  if (a.concepts?.length || a.basics?.length) {
    for (const ref of s.concepts) {
      const item = a.concepts?.find((c) => same(c.name, ref.name))
      if (item) {
        const known = []
        for (const name of item.prerequisites || []) {
          if ([...s.basics, ...s.concepts].some((c) => c !== ref && (same(c.name, name) || c.id === name))) continue
          const matches = [...s.syllabus, ...(s.index || [])].filter((t) => same(t.id, name) || same(t.topic, name))
          if (matches.length > 1) throw new Error('Use the exact prerequisite ID for ' + name)
          const [topic] = matches
          if (!topic || topic.id === ref.id)
            throw new Error('Unknown prerequisite for ' + ref.name + ': ' + name +
              '. Include the taught prerequisite as a full concept or basic in this save. Omit untaught links.')
          const existing = one(paths.filter((p) => posix.dirname(p) === folder('Concepts') &&
            same(stem(posix.basename(p)), safe(topic.topic))))
          const priorId = existing && (await read(existing)).content.match(/^\| Week \| ID .*?\r?\n.*?\r?\n\| .*? \| (.*?) \|/m)?.[1]
          known.push(priorId && same(priorId, topic.id) ? link(existing, topic.topic) : topic.id + ' · ' + topic.topic)
        }
        changes.set(
          ref.path,
          concept(await template('concepts'), (await read(ref.path)).content, { ...item, ...ref, known }, false, s),
        )
        continue
      }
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
    for (const f of a.formulas) {
      if (!f.concept || !f.symbols?.length)
        throw new Error('Resend the earlier formula with its concept and symbols: ' + f.name)
    }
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
            [title + ' Index', title + 's', title, pattern ? 'pattern-bundle' : 'formulas-bundle'].some(
              (name) => same(stem(posix.basename(p)), name),
            ),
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
      if (pattern) {
        for (const key of ['similar', 'alternative']) {
          if (!item[key]) continue
          const id = item[key].match(/^P\d+\b/)?.[0]
          if (!id || id === ref.id || !old.includes('| ' + id + ' | **'))
            throw new Error('Compare only another saved pattern ID. Resend the complete pattern without similar and alternative')
        }
      } else if (!s.concepts.some((c) => same(c.name, item.concept) || (c.id && same(c.id, item.concept)))) {
        throw new Error(
          'For ' +
            item.name +
            ' set concept to a taught ID (' +
            s.concepts.map((c) => c.id || c.name).join(', ') +
            ') or include the missing taught concept in concepts in this same call. Retry this ticket now.',
        )
      }
      const entry = { ...item, ...ref }
      if (pattern && a.why && a.patterns.length === 1) {
        const clues = entry.recognition.split(/[,;]\s+/)
        if (clues.length >= 3 && !entry.recognition.includes(a.why) &&
          (clues.every((part) => part.trim().split(/\s+/).length <= 3) || !/[.!?]$/.test(entry.recognition.trim())))
          entry.recognition = 'Look for these clues: ' + entry.recognition.replace(/[. ]+$/, '') + '. ' + a.why
      }
      pending.push({ kind, item: entry })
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
  if (a.practice && normalize(a.practice) === normalize(s.question))
    throw new Error('Change the practice values')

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
  if (bytes) {
    const section = (await vault.read(s.path, true)).content.split('## 01 ')[1]?.split('## 02 ')[0]
    if (!section?.includes(a.screenshot.storage === 'file' ? a.screenshot.name : bytes.toString('base64')))
      throw new Error('Verify saved screenshot')
    s.imageSaved = true
  }
  if (s.stage === 1 && a.formulas) {
    s.earlyFormulas = a.formulas
  } else if (s.stage > 1) {
    delete s.earlyFormulas
    delete s.earlySymbols
  }
  return written
}

// Chat clients use both TeX and Markdown delimiters. Leave file and identity fields intact.
function normalizeMath(record, depth = 0) {
  if (!record || typeof record !== 'object' || depth > 5) return
  for (let [key, value] of Object.entries(record)) {
    if (['attachment', 'screenshot', 'latex', 'ticket', 'study_id', 'instruction'].includes(key)) continue
    if (typeof value !== 'string') {
      normalizeMath(value, depth + 1)
      continue
    }
    if (['feedback', 'checked_answer', 'confusion', 'notes'].includes(key)) {
      value = value.replace(/^[ \t]*(?:learner|assistant|tutor|student):[ \t]*/gim, '')
    }
    record[key] = value
      .replace(/(?<!\\)\\\(([\s\S]*?)\\\)/g, (_, math) => '$' + math.trim() + '$')
      .replace(/(?<!\\)\\\[([\s\S]*?)\\\]/g, (_, math) => '$$' + math.trim() + '$$')
    if (['question', 'practice', 'feedback', 'checked_answer'].includes(key)) {
      record[key] = record[key]
        .replace(/\$\$([\s\S]*?)\$\$/g, (_, math) => '\n\n$$\n' + math.trim() + '\n$$\n\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
    }
  }
}

export async function study(name, a, { vault, inbox, client, conversation }) {
  const spec = studyTools.find((t) => t.name === name)
  normalizeMath(a)
  // Isolate malformed lesson blocks. Control fields, attachments and unknown keys always fail closed.
  const invalid = []
  if (name === 'save_study' && a && typeof a === 'object') {
    for (const key of ['concepts', 'basics', 'formulas', 'patterns', 'steps']) {
      if (!Object.hasOwn(a, key)) continue
      try {
        validate(a[key], spec.properties[key], key)
      } catch (error) {
        invalid.push({ key, message: error.message })
        delete a[key]
      }
    }
  }
  validate(a, { ...spec, type: 'object' })
  return vault.locked(async () => {
    const store = await session(vault, client, conversation)
    if (name === 'study_context') {
      const current = await begin(vault, store, a)
      if (a.attachment && !current.imageSaved && !current.draft?.screenshot) {
        current.expectsImage = true
        try {
          const base64 = await attachmentBase64(a.attachment)
          current.draft = { ...current.draft, screenshot: { base64 } }
        } catch {
          /* The local upload fallback is returned without exposing signed URLs. */
        }
      }
      return store.response(current, a.reload || !a.question || !!current.draft)
    }
    const s = store.find(a.study_id)
    if (invalid.length && (s.stage !== 2 || a.action === 'draft')) throw new Error(invalid[0].message)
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
    if (a.attachment) {
      if (a.screenshot?.base64 || a.screenshot?.inbox_id) throw new Error('Supply one image source')
      if (s.imageSaved) throw new Error('Question image already saved. Use image for another screenshot.')
      a.screenshot = { ...a.screenshot, base64: await attachmentBase64(a.attachment) }
      delete a.attachment
    } else if (s.draft?.screenshot && a.screenshot && !a.screenshot.base64 && !a.screenshot.inbox_id) {
      a.screenshot = { ...s.draft.screenshot, ...a.screenshot }
    }
    const { instruction, action, pause, ticket, study_id, ...fields } = a
    const draft = mergeDraft(s.draft, fields)
    a = { ...draft, instruction, action, pause, ticket, study_id }
    if (a.screenshot?.base64) validateImageBuffer(decodeBase64Image(a.screenshot.base64), a.screenshot.name)
    // Save only lesson data, never the approval or IDs allocated during a failed write.
    checkStage(s.stage, a, action === 'draft')
    if (a.screenshot?.inbox_id) {
      const { bytes } = await inbox.readBytes(a.screenshot.inbox_id)
      validateImageBuffer(bytes, a.screenshot.name)
    }
    if (s.stage === 2 && action !== 'draft') {
      s.pendingFields = [...new Set([
        ...(s.pendingFields || []).filter((key) => !Object.hasOwn(fields, key)),
        ...invalid.map(({ key }) => key),
      ])]
      s.draft = structuredClone(draft)
      await store.save()
      if (s.pendingFields.length)
        throw new Error((invalid[0]?.message || 'Incomplete lesson') +
          '. Other fields retained privately. Retry this ticket with corrected ' + s.pendingFields.join(', '))
    }
    checkLesson(s.stage, a, s.practice, action === 'draft')
    // Reuse what was taught instead of requiring the same explanation twice.
    if (s.stage === 2 && action !== 'draft' && !a.reasoning) {
      const explanations = (a.concepts || []).filter((c) => c.confusion)
        .flatMap((c) => [c.meaning, c.example])
        .filter((part) => !a.steps.some((step) => step.includes(part)))
      a.reasoning = [...new Set(explanations)].join('\n\n')
    }
    if (action === 'draft') {
      s.draft = draft
      return store.response(s)
    }
    if (s.stage === 1 && a.action !== 'early') {
      s.draft = draft
      s.receipts.push({ ticket, advanced: true, written: [] })
      s.stage = 2
      s.ticket = randomUUID()
      return { ...(await store.response(s, false, a.pause)), advanced: true, written: [] }
    }
    if (s.stage === 2 && !s.path && !a.concepts?.length) throw new Error('Resume the concept draft first')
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
    delete s.pendingFields
    s.practice ||= !!a.practice
    s.receipts.push({ ticket: a.ticket, saved_stage: s.stage, written })
    if (a.action === 'early') {
      delete draft.screenshot
      s.draft = draft
    } else delete s.draft
    if (a.action === 'early') a.pause = true
    else s.stage++
    s.ticket = s.stage <= 3 ? randomUUID() : undefined
    const result = await store.response(s, false, a.pause)
    if (a.screenshot?.inbox_id) await inbox.remove(a.screenshot.inbox_id).catch(() => {})
    return { ...result, verified: true, written }
  })
}

function mergeDraft(previous, fields) {
  const result = { ...previous, ...fields }
  for (const key of ['concepts', 'basics', 'formulas', 'patterns', 'difficulties']) {
    if (!fields[key]) continue
    if (!fields[key].length) continue
    const rows = new Map()
    if (key === 'concepts') {
      const seen = new Map()
      for (const row of fields.concepts) {
        const name = normalize(row.name)
        const other = seen.get(name)
        if (other && JSON.stringify(other) !== JSON.stringify(row))
          throw new Error('Give different course topics distinct names and IDs, or combine repeated entries for ' + row.name)
        seen.set(name, row)
      }
    }
    for (const row of [...(previous?.[key] || []), ...fields[key]]) {
      const id = normalize(row.name || row.id)
      // A corrected pattern can intentionally drop an invalid comparison.
      rows.set(id, key === 'patterns' ? row : { ...rows.get(id), ...row })
    }
    result[key] = [...rows.values()]
  }
  return result
}
