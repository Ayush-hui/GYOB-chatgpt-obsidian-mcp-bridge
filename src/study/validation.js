import { attachmentSchema } from '../attachment.js'

const text = { type: 'string', minLength: 1 }
const fields = (names) => Object.fromEntries(names.split(' ').map((k) => [k, text]))
const record = (properties, required = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})
const rows = (names, required = names) => ({
  type: 'array',
  maxItems: 40,
  items: record(fields(names), required.split(' ')),
})
const hints = { destructiveHint: false, openWorldHint: false }

const concepts = rows(
  'name id week meaning example example2 rule clues memory notes confusion',
  'name meaning example example2 rule clues memory',
)
concepts.items.properties.prerequisites = { type: 'array', items: text }
const formulas = rows('name concept latex use reading conditions limits')
formulas.items.properties.symbols = { ...rows('symbol pronunciation meaning'), minItems: 1 }
formulas.items.required.push('symbols')
const patterns = rows(
  'name recognition method similar variation alternative variant',
  'name recognition method variation variant',
)
const basics = rows(
  'name id meaning example purpose memory notes confusion',
  'name meaning example purpose memory',
)
const difficulties = rows('id difficulty test')

const requiredBlocks = {
  1: ['given', 'asked', 'clues', 'why', 'concepts'],
  2: ['steps', 'answer', 'check', 'patterns', 'memory', 'shortcut', 'mistakes'],
  3: ['practice', 'checked_answer'],
}

export function outline(stage) {
  const groups = stage === 1 ? { concepts, basics } : stage === 2 ? { formulas, patterns } : { difficulties }
  return {
    ...Object.fromEntries(Object.entries(groups).map(([key, schema]) => [key, schema.items.required])),
    lesson: requiredBlocks[stage],
  }
}

export const studyTools = [
  {
    name: 'study_context',
    description:
      'Starts or resumes a private lesson before teaching. Inputs are subject, title, exact question with setup, choices and marks, exam details if known, and the question screenshot as attachment. Returns syllabus topics and the current step. A study_id and weeks retrieve specific pages.',
    annotations: {
      ...hints,
      title: 'Study a question',
      openWorldHint: true,
      readOnlyHint: true,
      idempotentHint: false,
    },
    required: [],
    properties: {
      ...fields('study_id subject title exam year number topic'),
      question: {
        ...text,
        description: 'Full transcription in source order. Keep all panels, shared setup, references, tables, given working with every blank, options, marks and answer format. Preserve the whole prompt even when solving one part. Exclude grading and site controls.',
      },
      attachment: attachmentSchema,
      has_screenshot: { type: 'boolean' },
      weeks: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 12 },
      reload: { type: 'boolean' },
    },
  },
  {
    name: 'save_study',
    description:
      'Records taught material for an active study ticket. Draft stores private progress. Finish uses the learner’s direct completion phrase for this stage. Stage 1 advances privately, 2 writes the lesson, 3 writes practice. Early saves taught concepts and pauses. Optional attachment supplies a missing question image.',
    annotations: { ...hints, title: 'Save this study stage', readOnlyHint: false, idempotentHint: true },
    required: ['study_id', 'ticket'],
    properties: {
      ...fields('study_id ticket given asked clues why notes practice checked_answer'),
      data: { ...text, description: 'Only material missing from the original transcription, such as a shared table or unfinished derivation. No repeated text or answers.' },
      pause: { type: 'boolean' },
      action: { enum: ['draft', 'finish', 'early'] },
      ...fields('instruction feedback'),
      concepts,
      basics,
      formulas,
      patterns,
      difficulties,
      steps: { type: 'array', minItems: 1, items: text },
      ...fields('reasoning answer check memory shortcut mistakes'),
      attachment: attachmentSchema,
      screenshot: record({ ...fields('inbox_id base64 name'), storage: { enum: ['inline', 'file'] } }),
    },
  },
]

export function validate(value, schema, key = 'input') {
  const fail = () => {
    throw new Error('Invalid or missing study field: ' + key)
  }
  if (schema.type === 'integer') {
    if (!Number.isSafeInteger(value) || value < 1) fail()
  } else if (schema.enum) {
    if (!schema.enum.includes(value)) fail()
  } else if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail()
    for (const k of schema.required) if (!Object.hasOwn(value, k)) throw new Error('Missing ' + key + '.' + k)
    for (const [k, v] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, k)) fail()
      validate(v, schema.properties[k], k)
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length < schema.minItems || value.length > schema.maxItems) fail()
    for (const v of value) validate(v, schema.items, key)
  } else if (typeof value !== schema.type) fail()
  else if (schema.type === 'string') {
    if (!value.trim() || value.includes('\0')) fail()
    if (/^(name|title|id|number|exam|year|week)$/.test(key) && /[\r\n|[\]#^]/.test(value)) fail()
    if (!['base64', 'download_url', 'latex'].includes(key)) {
      if (/\[\[\s*\[?-?\d/.test(value)) throw new Error('Use a displayed bmatrix instead of nested brackets')
      for (const m of value.matchAll(/\\begin\{([bpvV]?matrix)\}/g)) {
        const end = '\\end{' + m[1] + '}'
        const rest = value.slice(m.index)
        if (
          !rest.includes(end) ||
          !rest
            .slice(rest.indexOf(end))
            .trimEnd()
            .match(/\\end\{[bpvV]?matrix\}[^$]*\$\$/) ||
          !/\$\$[^$]*$/.test(value.slice(0, m.index))
        )
          throw new Error('Wrap matrices in $$ display math')
      }
    }
    if (key === 'question' && /\\begin\{[bp]?matrix\}/.test(value) && /\[\[/.test(value)) fail()
    if (key !== 'base64' && /^(?:## |[> ]*\[!check\]|[> ]*\^[\w-]+$)|gyob-image:|data:image\//im.test(value))
      fail()
  }
}

export function checkStage(stage, a, draft) {
  if (!draft) {
    const words = a.instruction?.trim().replace(/[.!]+$/, '')
    if (
      !/^(?:please )?(?:(?:i['’]m |i am )?done(?: with (?:this stage|concepts|the solution|practice))?|finish(?: this stage)?|update (?:my |the )?(?:vault|notes)|save(?: only| now| my notes)?|move (?:on|to (?:the )?(?:solution|next stage)))$/i.test(
        words,
      )
    )
      throw new Error(
        'Wait for a direct finish instruction. Do not turn questions or negations into approval.',
      )
    if (stage === 1 && /save only$/i.test(words)) a.action = 'early'
    if (
      (/move|with concepts/i.test(words) && stage !== 1) ||
      (/with the solution/i.test(words) && stage !== 2) ||
      (/with practice/i.test(words) && stage !== 3)
    )
      throw new Error('Finish only the active stage')
    if (/save only$/i.test(words)) a.pause = true
    if (a.action === 'early' && (stage !== 1 || !/save|update/i.test(words)))
      throw new Error('Early save requires an explicit save request during concepts')
  }
  if (stage === 1) {
    if (a.reasoning || a.steps || a.answer || a.check || a.patterns || a.memory || a.shortcut || a.mistakes)
      throw new Error('Stay at concepts until understood')
  }
  if (stage < 3 && (a.practice || a.checked_answer || a.difficulties || a.feedback))
    throw new Error('Wait for practice. Omit difficulties, practice, checked_answer and feedback until stage 3.')
  if (a.screenshot && !!a.screenshot.inbox_id === !!a.screenshot.base64)
    throw new Error('Supply one image source')
}

export function checkLesson(stage, a, hasPractice, draft) {
  if (!draft && !(stage === 3 && hasPractice)) {
    const missing = requiredBlocks[stage].filter((key) => !a[key]?.length)
    if (missing.length) throw new Error('Complete the taught fields: ' + missing.join(', '))
    if (stage === 2 && a.steps.length < 2) throw new Error('Show each calculation and explain why')
  }
  if (!!a.practice !== !!a.checked_answer || (hasPractice && a.practice))
    throw new Error('Keep one practice question and its checked answer')
  if (stage === 3 && (!!a.answer !== !!a.check || !!a.given !== !!a.asked))
    throw new Error('Pair answer with check and given with asked')
  for (const row of a.difficulties || []) {
    if (!/[?？]\s*$/.test(row.test) || /\b(?:learner:|answered|feedback:|score:)/i.test(row.test))
      throw new Error(
        'Test myself must end with a question. Move attempts and results to feedback and retry.',
      )
  }
  for (const c of a.concepts || []) {
    if (c.example.trim().toLowerCase() === c.example2.trim().toLowerCase()) throw new Error('Give two different worked examples for ' + c.name)
  }
  for (const p of a.patterns || []) {
    if (
      p.variant.trim().toLowerCase() === p.variation.trim().toLowerCase() ||
      [p.variant, p.variation].some((v) => {
        const words = v.match(/[\p{L}\p{N}]+/gu) || []
        const task = v.trim()
        if (words.length < 3) return true
        if (/\b(?:original|previous|above|same)\s+(?:question|problem|example|exercise|data|values)\b/i.test(task) &&
          /\b(?:different|change|replace|modify|vary|repeat|swap|instead|new)\b/i.test(task)) return true
        if (/^(?:\w+\s+){1,3}(?:answer|result|value|solution|question|problem)[.?!]*$/i.test(task) &&
          !/[\d$=]/.test(task)) return true
        return /^(?:different|changed|another|same|similar|variation of)\b[^?？.!]*[.]?$/i.test(task)
      })
    )
      throw new Error('For ' + p.name + ', write variation and variant as different full exam questions with all data and a direct question or task. Do not describe how to change the original.')
  }
  for (const f of a.formulas || []) {
    if (f.reading.trim() === f.latex.trim()) throw new Error('Read the formula in words')
    if (f.latex.includes('$')) throw new Error('Use bare LaTeX in latex')
    if (
      f.latex.includes('\\sum') &&
      (!/sum/i.test(f.reading) ||
        !f.symbols.some((r) => /sum|sigma|∑/i.test(r.symbol + ' ' + r.pronunciation)))
    )
      throw new Error('For ' + f.name + ', read the sum with both bounds. Add a symbols row for ∑, pronounced sigma, meaning add the terms')
  }
}
