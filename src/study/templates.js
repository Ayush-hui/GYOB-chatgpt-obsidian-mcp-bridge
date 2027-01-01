import { readSkill, normalize } from './session.js'
import { sha256Hex } from '../config.js'

export const stem = (path) => path.replace(/\.md$/i, '')
export const link = (path, label, block = '') =>
  '[[' + stem(path) + (block ? '#^' + block : '') + '\\|' + label + ']]'
const inlineMath = (v) =>
  v.replace(/\$\$([\s\S]*?)\$\$/g, (_, math) => '$' + math.trim().replace(/\r?\n/g, ' ') + '$')
const cell = (v) =>
  inlineMath(v || '')
    .replace(/(?<!\\)\|/g, '\\|')
    .replace(/\r?\n/g, '<br>')
const join = (values) => [...new Set(values.filter(Boolean))].join('<br>')
const quote = (v) => v?.replace(/\r?\n/g, '\n> ')
const lines = (text) => text.split(/\r?\n/)
const sections = (text) => text.replaceAll('\r\n', '\n').split(/(?=^## )/m)
const heading = (section) => lines(section)[0]
const body = (section) => lines(section).slice(1).join('\n').trim()
const append = (text, value) =>
  !value || text.includes(value) ? text : text.trimEnd() + '\n\n' + value + '\n'

function fill(template, fields) {
  return lines(template)
    .map((line) =>
      line
        .replace(/\{([^{}]+)\}/g, (_, key) => {
          if (!Object.hasOwn(fields, key)) throw new Error('Unknown template field: ' + key)
          return /^(> )?\|/.test(line) ? cell(fields[key]) : fields[key] || ''
        })
        .trimEnd(),
    )
    .join('\n')
}

export async function templates() {
  const rules = await readSkill('references/save')
  const allowed = new Set([...rules.matchAll(/\]\(([a-z-]+)\.md\)/g)].map((m) => m[1]))
  const cache = new Map()
  return (name) => {
    if (!allowed.has(name)) throw new Error('Missing template in study save rules: ' + name)
    if (!cache.has(name)) cache.set(name, readSkill('references/' + name))
    return cache.get(name)
  }
}

function addCell(row, index, value) {
  const cells = row.split(' | ')
  if (cells[index] === undefined) throw new Error('Unexpected study table layout')
  const last = index === cells.length - 1
  const current = last ? cells[index].replace(/ \|$/, '') : cells[index]
  cells[index] = join([...current.split('<br>'), value]) + (last ? ' |' : '')
  return cells.join(' | ')
}

export function concept(template, old, item, basic, s) {
  const q = link(s.path, s.qid)
  const required = [...s.basics, ...s.concepts].filter(
    (b) =>
      b.path !== item.path &&
      item.prerequisites?.some((n) => normalize(n) === normalize(b.name) || n === b.id),
  )
  const prereqs = join([...required.map((b) => link(b.path, b.name)), ...(item.known || [])])
  const text = fill(template, {
    'Basic concept': item.name,
    'Course concept': item.name,
    Week: item.week,
    'Concept ID': item.id,
    'Prerequisite links': prereqs,
    'Question path': stem(s.path),
    'Question ID': s.qid,
    'Learner’s own words, additions, corrections and screenshots': quote(item.notes),
    'What confused me and what helped': quote(item.confusion),
    'Plain explanation': item.meaning,
    'Simple meaning': item.meaning,
    'Small example with an answer': [item.example, item.example2].filter(Boolean).join('\n\n'),
    'One tiny worked example': item.example,
    'Main rule or displayed equation': item.rule,
    'Words or details that point to this concept': item.clues,
    'How this helps with the current concept or question': item.purpose,
    'One mental shortcut': item.memory,
  })
  if (!old) return text
  const [intro, ...parts] = sections(text)
  let result = old
  const row = lines(old).find((l) =>
    basic ? l.startsWith('| Related questions |') : /^\| (?!Week |---)/.test(l),
  )
  if (row && old.includes(basic ? '| Related questions |' : '| Week | ID |')) {
    let updated = addCell(row, basic ? 1 : 3, q)
    if (!basic) {
      const cells = updated.split(' | ')
      if (cells[0] === '| ' && item.week) cells[0] += item.week
      if (!cells[1] && item.id) cells[1] = item.id
      updated = cells.join(' | ')
    }
    if (!basic) for (const value of prereqs.split('<br>').filter(Boolean)) updated = addCell(updated, 2, value)
    result = old.replace(row, () => updated)
  } else result = append(old, body(intro))
  for (const part of parts.flatMap((p) => p.split(/(?=^### My confusion)/m))) {
    const chunks = result.split(/(?=^###? )/m)
    const i = chunks.findIndex((c) => heading(c) === heading(part))
    if (i < 0) result = append(result, part.trim())
    else if (body(part) && body(part) !== '>') {
      chunks[i] = append(chunks[i], body(part)).trimEnd() + '\n\n'
      result = chunks.join('')
    }
  }
  return result.trimEnd() === old.trimEnd() ? old : result
}

export function indexEntry(template, old, item, kind, s) {
  const pattern = kind === 'patterns'
  const topics = pattern
    ? s.concepts
    : s.concepts.filter(
        (c) =>
          item.concept &&
          (normalize(item.concept) === normalize(c.name) ||
            (c.id && normalize(c.id) === normalize(item.concept))),
      )
  const topicLinks = topics.map(
    (c) => (c.week ? 'Week ' + c.week + ' · ' : '') + link(c.path, c.id || c.name),
  )
  const exam = [s.exam, s.year].filter(Boolean).join(' · ')
  const related = (pattern ? s.formulas : s.patterns).map((r) =>
    link(r.path, pattern ? r.name : r.id, r.anchor),
  )
  const q = link(s.path, s.qid)
  const groups = (old || heading(template) + '\n').split(/\r?\n---\r?\n/)
  const pos = groups.findIndex((g) => lines(g).includes('^' + item.anchor))
  if (pos >= 0) {
    const group = lines(groups[pos])
    const i = group.findIndex((l) => l.includes('**') && l.startsWith('| '))
    if (i < 0) throw new Error('Check index row for ' + item.name)
    let row = addCell(group[i], pattern ? 2 : 3, q)
    for (const l of related) row = addCell(row, pattern ? 3 : 4, l)
    for (const topic of topicLinks) row = addCell(row, pattern ? 4 : 2, topic)
    row = addCell(row, 5, exam)
    if (pattern) {
      const count = new Set([...row.split(' | ')[2].matchAll(/\[\[([^\\|\]]+)/g)].map((m) => normalize(m[1])))
        .size
      row = row.replace(/ \| \d+ \|$/, ' | ' + count + ' |')
    }
    group[i] = row
    // Add missing facts without replacing a learner's explanation.
    const details = pattern
      ? [
          ['Recognition', item.recognition, item.method],
          ['Similar-looking patterns', item.similar, item.variation],
        ]
      : [
          ['When to use', item.use, item.reading],
          ['Conditions', item.conditions, item.limits],
        ]
    for (const [label, left, right] of details) {
      const start = group.findIndex((l) => l.startsWith('> | ' + label + ' |'))
      if (start < 0 || !group[start + 2]?.startsWith('> | '))
        throw new Error('Check ' + label + ' for ' + item.name)
      const update = (at, x, y) => {
        const cells = group[at].slice(4, -2).split(' | ')
        group[at] =
          '> | ' + [x, y].map((v, i) => join([...cells[i].split('<br>'), cell(v)])).join(' | ') + ' |'
      }
      update(start + 2, left, right)
      if (label === 'Similar-looking patterns' && group[start + 3]?.startsWith('> | '))
        update(start + 3, item.alternative, item.variant)
    }
    groups[pos] = group.join('\n')
    return groups.join('\n---\n')
  }
  let entry = body(template)
    .replace('[[{Formula index path}#^{formula-anchor}\\|{Formula name}]]', '{related}')
    .replace('[[{Pattern index path}#^{pattern-anchor}\\|{Pattern ID}]]', '{related}')
    .replace('{Exam} · {Year}', '{exam}')
  entry = fill(entry.replace('Week {Week} · [[{Concept path}\\|{Concept ID}]]', '{topics}'), {
    topics: join(topicLinks),
    related: join(related),
    exam,
    'Formula name': item.name,
    LaTeX: item.latex,
    'Question path': stem(s.path),
    'Question ID': s.qid,
    'Pattern ID': item.id,
    'Pattern name': item.name,
    'pattern-anchor': item.anchor,
    'formula-anchor': item.anchor,
    'Distinct question count': '1',
    'Clue and purpose': item.use,
    'Read the formula in simple words': item.reading,
    'What must be true': item.conditions,
    'When the formula fails and what to use instead': item.limits,
    'Deciding clue': item.recognition,
    'Steps that work across questions': item.method,
    'Similar method and key difference': item.similar,
    'A different way to ask this pattern': item.variation,
    'Another common mix-up': item.alternative,
    'A fresh exam-style context for the same method': item.variant,
  })
  return (
    (old?.trimEnd() || heading(template)) + (old?.includes('\n|') ? '\n\n---' : '') + '\n\n' + entry + '\n'
  )
}

export function question(template, old, a, s) {
  const [intro, ...parts] = sections(template)
  if (parts.length !== 12) throw new Error('Expected 12 question sections')
  const meta = [
    [s.exam, s.year].filter(Boolean).join(' · '),
    s.number,
    join(s.concepts.map((c) => c.week).sort((a, b) => Number(a) - Number(b))),
    join([
      ...s.concepts.map((c) => link(c.path, c.id || c.name)),
      ...s.basics.map((b) => '↳ ' + link(b.path, b.name) + (b.id ? ' · ' + b.id : '')),
    ]),
    join(s.formulas.map((f) => link(f.path, f.name, f.anchor))),
    join(s.patterns.map((p) => link(p.path, p.id, p.anchor))),
  ]
  let n = 0
  const header = fill(
    intro.replace(/^\| (\*\*.*?\*\*) \| .*$/gm, (_, label) => '| ' + label + ' | {meta' + n++ + '} |'),
    {
      'Question ID': s.qid,
      'Short title': s.title,
      'Original question exactly as given': '',
      ...Object.fromEntries(meta.map((v, i) => ['meta' + i, v])),
    },
  )
  const rendered = [
    '',
    [
      s.question,
      '<!-- gyob-source-' + sha256Hex(normalize(s.question)) + ' -->',
      a.data,
      s.expectsImage && !s.imageSaved && !a.screenshot
        ? 'Screenshot missing. Use the local upload page.'
        : '',
    ]
      .filter(Boolean)
      .join('\n\n'),
    a.given && a.asked && fill(body(parts[1]), { 'Known facts': a.given, 'What to find': a.asked }),
    ...['concepts', 'basics'].map((k) =>
      a[k]
        ?.map((item) => {
          const c = s[k].find((x) => normalize(x.name) === normalize(item.name))
          return (
            '[[' +
            stem(c.path) +
            '|' +
            c.name +
            ']]' +
            (c.id ? ' · ' + c.id : '') +
            (item.meaning ? ' — ' + item.meaning : '')
          )
        })
        .join('\n\n'),
    ),
    a.clues &&
      fill(body(parts[4]), {
        'Exact words or details that point to the method': a.clues,
        'Why the clue fits this concept': a.why,
      }),
    a.formulas
      ?.map((f) =>
        fill(body(parts[5]).split('| {Symbol}')[0], {
          'Formula in LaTeX': f.latex,
          'Formula in plain words': f.reading,
        }),
      )
      .map(
        (v, i) =>
          v +
          a.formulas[i].symbols
            .map(
              (r) =>
                '| ' +
                [r.symbol.includes('$') ? r.symbol : '$' + r.symbol + '$', r.pronunciation, r.meaning]
                  .map(cell)
                  .join(' | ') +
                ' |',
            )
            .join('\n'),
      )
      .join('\n\n'),
    a.steps && [...a.steps.map((step, i) => i + 1 + '. ' + step), a.reasoning].filter(Boolean).join('\n\n'),
    a.answer &&
      fill(body(parts[7]), { 'Result with units if needed': a.answer, 'Verify the result': a.check }),
    a.patterns
      ?.map((p) => {
        const r = s.patterns.find((x) => normalize(x.name) === normalize(p.name))
        return fill(body(parts[8]), {
          'Pattern index path': stem(r.path),
          'pattern-anchor': r.anchor,
          'Pattern ID': r.id,
          'Pattern name': p.name,
          'Memory trick': a.memory,
          'Safe shortcut and when it works': a.shortcut,
        })
      })
      .join('\n\n'),
    a.mistakes,
    a.practice &&
      fill(body(parts[10]).replace(/^\| \{Actual difficulty\}.*$/m, '{rows}'), {
        rows: difficultyRows(a),
        'One question with the same pattern and new values, including any required data': a.practice,
        'Checked calculation and answer': quote(a.checked_answer),
      }),
    a.notes,
  ]
  const existing = sections(old || '')
  let top = existing[0] || header
  if (old && !top.includes('| **Exam**'))
    top = append(top, body(header).slice(body(header).indexOf('| **Exam**')))
  for (const row of lines(header).filter((l) => l.startsWith('| **'))) {
    const prefix = row.split(' | ')[0] + ' | '
    const prior = lines(top).find((l) => l.startsWith(prefix))
    if (prior && prior !== row) {
      let next = prior
      for (const value of row.slice(prefix.length, -2).split('<br>')) next = addCell(next, 1, value)
      top = top.replace(prior, () => next)
    }
  }
  const output = [top.trimEnd()]
  for (const i of [7, 8]) {
    if (rendered[i])
      rendered[i] = rendered[i]
        .replace(/\$\$([\s\S]*?)\$\$/g, (_, math) => '\n\n$$\n' + math.trim() + '\n$$\n\n')
        .trim()
  }
  for (let i = 1; i <= 12; i++) {
    const title = heading(parts[i - 1])
    const matching = existing.filter((p) => heading(p) === title)
    if (matching.length > 1) throw new Error('Duplicate heading: ' + title)
    const prior = matching[0]
    let value = prior ? body(prior) : ''
    if (i === 1 && value.includes(s.question)) rendered[i] = a.data
    if (i === 1 && a.screenshot)
      value = value.replace('Screenshot missing. Use the local upload page.', '').trim()
    if (i === 11 && value) {
      for (const row of lines(difficultyRows(a)).filter(Boolean)) {
        if (!value.includes('### Practice question')) throw new Error('Check personal test layout')
        const id = row.match(/<!-- difficulty-[a-f0-9]+ -->/)?.[0]
        const previous = id && lines(value).find((l) => l.includes(id))
        if (previous) value = value.replace(previous, () => row)
        else if (!value.includes(row))
          value = value.replace(/\n+(?=### Practice question)/, () => '\n' + row + '\n\n')
      }
    } else if (rendered[i]) {
      if ([1, 3, 4, 12].includes(i)) {
        const additions = [3, 4].includes(i) ? rendered[i].split('\n\n') : [rendered[i]]
        for (const addition of additions) value = append(value, addition).trim()
      } else if (!value || value === rendered[i] || s.hashes?.[i] === sha256Hex(value)) {
        // Only replace sections we generated and the learner has left untouched.
        value = rendered[i]
        s.hashes ??= {}
        s.hashes[i] = sha256Hex(value.trim())
      } else if (!value.includes(rendered[i])) value = append(value, rendered[i]).trim()
    }
    if (i === 11 && a.feedback) value = append(value, '> [!note]- Feedback\n> ' + quote(a.feedback)).trim()
    output.push([title, value].filter(Boolean).join('\n\n'))
  }
  for (const extra of existing.slice(1))
    if (!parts.some((p) => heading(p) === heading(extra))) output.push(extra.trimEnd())
  return output.join('\n\n') + '\n'
}

function difficultyRows(a) {
  return (a.difficulties || [])
    .map(
      (r) =>
        '| ' +
        cell(r.difficulty) +
        ' | ' +
        cell(r.test) +
        ' <!-- difficulty-' +
        sha256Hex(normalize(r.id)).slice(0, 16) +
        ' --> |',
    )
    .join('\n')
}
