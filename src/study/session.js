import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { sha256Hex, writeSecureFile } from '../config.js'

export const readSkill = (file) => fs.readFile(new URL('../../skills/' + file + '.md', import.meta.url), 'utf8')
export const normalize = (s) => s.trim().replace(/\s+/g, ' ').toLowerCase()

export async function session(vault, client, conversation) {
  if (!client || !vault.dataDir) throw new Error('Study requires local settings and a signed-in client')
  const dir = await fs.realpath(vault.dataDir)
  const rel = path.relative(vault.root, dir)
  if (!path.isAbsolute(rel) && !rel.startsWith('..' + path.sep) && rel !== '..')
    throw new Error('Keep study settings outside the vault')
  const file = path.join(dir, 'study-' + sha256Hex(JSON.stringify([vault.root, client])) + '.json')
  const chat = typeof conversation === 'string' && conversation ? sha256Hex(conversation) : null
  let state = { studies: [], delivered: {} }
  try {
    state = JSON.parse(await fs.readFile(file, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const save = () => writeSecureFile(file, JSON.stringify(state))
  const available = state.studies.filter((s) => s.chat === chat)
  function find(id) {
    const matches = available.filter((s) => (id ? s.id === id : chat && s.stage <= 3))
    if (matches.length > 1)
      throw new Error('Choose a study_id: ' + matches.map((s) => s.title + ' ' + s.id).join(', '))
    if (!matches.length) throw new Error('Provide a valid study_id or start with subject, question and title')
    return matches[0]
  }
  function start(a, subject, syllabus) {
    const identity = sha256Hex(
      JSON.stringify([subject, a.exam, a.year, a.number, a.question].map((v) => normalize(v || ''))),
    )
    const existing = chat && available.find((s) => s.identity === identity)
    if (existing) return existing
    const study = {
      chat,
      identity,
      subject,
      syllabus,
      id: randomUUID(),
      ticket: randomUUID(),
      stage: 1,
      title: a.title,
      question: a.question,
      exam: a.exam,
      year: a.year,
      number: a.number,
      versions: {},
      receipts: [],
      concepts: [],
      basics: [],
      formulas: [],
      patterns: [],
    }
    state.studies.push(study)
    return study
  }
  async function response(s, reload = false, pause = false) {
    const result = {
      study_id: s.id,
      subject: s.subject,
      question: s.question,
      exam: s.exam,
      year: s.year,
      number: s.number,
      path: s.path,
      question_id: s.qid,
      stage: s.stage > 3 ? 'complete' : s.stage,
      ticket: s.ticket,
      syllabus: s.stage === 1 || reload ? s.syllabus : undefined,
      paused: pause,
      next: pause || s.stage > 3 ? 'Stop' : ['', 'Understand', 'Solve', 'Test myself'][s.stage],
    }
    if (s.stage <= 3 && !pause) {
      const name = ['concepts', 'solution', 'practice'][s.stage - 1]
      const skill = await readSkill('gyob-' + name + '/SKILL')
      const delivered = (state.delivered[chat || s.id] ??= {})
      if (reload || delivered[name] !== sha256Hex(skill)) result.skill = skill
      delivered[name] = sha256Hex(skill)
      if (s.stage === 3) result.practice_saved = !!s.practice
    }
    await save()
    return result
  }
  const reserved = (subject) =>
    state.studies.filter((s) => s.subject === subject && s.qid).map((s) => Number(s.qid.slice(1)))
  return { find, start, response, save, reserved }
}
