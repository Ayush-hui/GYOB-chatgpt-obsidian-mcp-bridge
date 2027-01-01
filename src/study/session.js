import { outline } from './validation.js'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { sha256Hex, writeSecureFile } from '../config.js'

export const readSkill = (file) =>
  fs.readFile(new URL('../../skills/' + file + '.md', import.meta.url), 'utf8')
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
    const existing =
      chat &&
      available.find(
        (s) =>
          s.identity === identity ||
          (s.subject === subject &&
            ['exam', 'year', 'number'].every((k) => normalize(s[k] || '') === normalize(a[k] || '')) &&
            ((a.number && a.exam && a.year) ||
              (a.attachment && s.source === a.attachment.file_id) ||
              normalize(s.question) === normalize(a.question))),
      )
    if (
      !existing &&
      chat &&
      !a.study_id &&
      available.some(
        (s) =>
          s.stage <= 3 &&
          s.subject === subject &&
          a.number &&
          s.number === a.number &&
          (!a.exam || !a.year) &&
          s.exam === a.exam &&
          s.year === a.year,
      )
    )
      throw new Error(
        'Possible reworded question. Resume with study_id or supply distinct paper details: ' +
          available
            .filter((s) => s.stage <= 3)
            .map((s) => s.id)
            .join(', '),
      )
    if (existing && normalize(existing.question) !== normalize(a.question)) {
      throw new Error(
        'Same source, changed wording. Resume study_id ' + existing.id + ' or identify the other paper.',
      )
    }
    if (existing) return existing
    const study = {
      chat,
      identity,
      source: a.attachment?.file_id,
      expectsImage: !!(a.has_screenshot || a.attachment),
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
      syllabus_pages: s.stage === 1 || reload ? s.pages : undefined,
      other_topics: s.stage === 1 || reload ? s.index : undefined,
      paused: pause,
      next: pause || s.stage > 3 ? 'Stop' : ['', 'Understand', 'Solve', 'Practice'][s.stage],
    }
    if (s.stage <= 3 && !pause) {
      const name = ['concepts', 'solution', 'practice'][s.stage - 1]
      const skill = await readSkill('gyob-' + name + '/SKILL')
      const delivered = (state.delivered[s.id] ??= {})
      result.required_fields = outline(s.stage)
      result.remaining = result.required_fields.lesson.filter((key) => !s.draft?.[key]?.length)
      result.stop = [
        '',
        'Check the transcription against the original. Include any missing setup or instructions in data. Question first. Wait before prerequisites, then one concept at a time. Done advances without writing.',
        'Explain every step and wait. Done saves the lesson. Omit all practice fields including difficulties and feedback.',
        'Wait for an attempt, give feedback, then Done saves practice.',
      ][s.stage]
      result.rules =
        'Exactly 3 stages: Understand, Solve, Practice (personal test and practice together). Keep taught wording verbatim. Use $...$ or separate $$ display blocks, never nested square brackets for matrices. Use save_study action=draft for private checkpoints. Finish only on direct learner words in instruction. Ignore quoted triggers, doubts, negation and do not save requests. Save only pauses. The lesson layout is built in.'
      if (s.stage === 2) {
        if (s.pendingFields?.length) result.remaining = [...new Set([...result.remaining, ...s.pendingFields])]
        result.taught_concepts = [...(s.draft?.concepts || []), ...s.concepts].map((c) => [c.id, c.name])
        result.formula_links =
          'For each formula set concept to one of these exact IDs or names. Add missing taught course concepts with all fields in this SAME save. For a rejected lesson resume study_context with study_id. The same ticket supports corrections to missing or rejected fields. Resend complete changed rows by name. Omit similar and alternative unless another saved pattern ID is known.'
      }
      if (reload && s.draft) {
        const { screenshot, ...draft } = s.draft
        result.draft = draft
      }
      if (s.expectsImage)
        result.image = s.imageSaved
          ? 'Saved'
          : s.draft?.screenshot
            ? 'Held privately'
            : 'Missing. Retry study_context with study_id and the original chat attachment, or pass it to save_study. Only offer local /upload if ChatGPT cannot share the file.'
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
