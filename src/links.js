import path from 'node:path'

const normSlashes = (p) => p.replaceAll('\\', '/')
const stripMd = (p) => p.replace(/\.md$/i, '')
const dirOf = (p) => {
  const d = path.posix.dirname(normSlashes(p))
  return d === '.' ? '' : d
}

function isExternalUrl(target) {
  return /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')
}

function safeDecodeUri(str) {
  try {
    return decodeURIComponent(str)
  } catch {
    return str
  }
}

function encodeMarkdownPath(p) {
  return p
    .split('/')
    .map((seg) => encodeURIComponent(seg).replaceAll('%2E', '.').replaceAll('%2D', '-').replaceAll('%5F', '_'))
    .join('/')
}

function isEscaped(str, idx) {
  let backslashes = 0
  for (let i = idx - 1; i >= 0 && str[i] === '\\'; i--) backslashes++
  return backslashes % 2 === 1
}

// Fenced code blocks may be indented (up to 3 spaces at top level, or more inside list items)
// and may carry blockquote ('>') and/or list-marker prefixes.
const FENCE_OPEN_RE = /^[ \t]*(?:>[ \t]?[ \t]*)*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})([^\r\n]*)$/
const FENCE_CLOSE_RE = /^[ \t]*(?:>[ \t]?[ \t]*)*(`{3,}|~{3,})[ \t]*$/

function readLineAt(content, from) {
  const nl = content.indexOf('\n', from)
  const end = nl === -1 ? content.length : nl
  const text = content.slice(from, end).replace(/\r$/, '')
  return { text, next: nl === -1 ? content.length : nl + 1, eof: nl === -1 }
}

/**
 * Splits content into ignored ranges: fenced code blocks (including indented,
 * blockquote-prefixed and list-continuation fences), inline code spans, and
 * LaTeX math spans ($$...$$ and $...$). Handles escaped dollars (\$).
 *
 * Inline math delimiter rules follow Obsidian/MathJax: an opening `$` must not be
 * followed by whitespace; a closing `$` must not be preceded by whitespace and must
 * not be followed by a digit, so currency prose like "Price $5 ... $10" is not math.
 */
export function findCodeRanges(content, { placement = false } = {}) {
  const ranges = []
  let i = 0
  const len = content.length
  while (i < len) {
    const atLineStart = i === 0 || content[i - 1] === '\n'
    if (placement && i === 0 && /^\uFEFF?---[ \t]*\r?\n/.test(content)) {
      const close = /^(?:---|\.\.\.)[ \t]*\r?$/gm
      close.lastIndex = content.indexOf('\n') + 1
      i = close.exec(content) ? close.lastIndex : len
      ranges.push([0, i])
      continue
    }
    if (placement && (content.startsWith('<!--', i) || content.startsWith('%%', i))) {
      const html = content.startsWith('<!--', i)
      const marker = html ? '-->' : '%%'
      const end = content.indexOf(marker, i + (html ? 4 : 2))
      const next = end < 0 ? len : end + marker.length
      ranges.push([i, next])
      i = next
      continue
    }
    // Fenced code block
    if (atLineStart) {
      const { text, next, eof } = readLineAt(content, i)
      const fm = FENCE_OPEN_RE.exec(text)
      if (fm && !(fm[1][0] === '`' && fm[2].includes('`'))) {
        const fenceChar = fm[1][0]
        const fenceLen = fm[1].length
        const start = i
        let pos = eof ? len : next
        while (pos < len) {
          const cl = readLineAt(content, pos)
          const cm = FENCE_CLOSE_RE.exec(cl.text)
          pos = cl.eof ? len : cl.next
          if (cm && cm[1][0] === fenceChar && cm[1].length >= fenceLen) break
        }
        ranges.push([start, pos])
        i = pos
        continue
      }
    }
    // Inline code span
    if (content[i] === '`') {
      let tickLen = 0
      while (i + tickLen < len && content[i + tickLen] === '`') tickLen++
      const ticks = '`'.repeat(tickLen)
      const closeIdx = content.indexOf(ticks, i + tickLen)
      if (closeIdx !== -1 && !content.slice(i + tickLen, closeIdx).includes('\n\n')) {
        ranges.push([i, closeIdx + tickLen])
        i = closeIdx + tickLen
        continue
      }
      i += tickLen
      continue
    }
    // Display LaTeX math: $$...$$
    if (content[i] === '$' && content[i + 1] === '$' && !isEscaped(content, i)) {
      let j = i + 2
      let closed = false
      while (j + 1 < len) {
        if (content[j] === '$' && content[j + 1] === '$' && !isEscaped(content, j)) {
          ranges.push([i, j + 2])
          i = j + 2
          closed = true
          break
        }
        j++
      }
      if (closed) continue
      if (placement) {
        ranges.push([i, len])
        break
      }
      i += 2
      continue
    }
    // Inline LaTeX math: $...$ (single line / same paragraph, not escaped)
    if (content[i] === '$' && !isEscaped(content, i)) {
      const nextCh = content[i + 1]
      let closed = false
      // A `$` immediately followed by a number and then a currency-like delimiter
      // (whitespace, sentence punctuation, closing bracket) is currency prose, not an
      // opener: "Price $5 ... $10", "$5, ...". Math that merely starts with a digit
      // (`$5 + x$`, `$2x$`, `$5$`) has a non-delimiter right after the number.
      const currency = /^\$\d[\d,]*(?:\.\d+)?/.exec(content.slice(i, i + 32))
      const currencyAfter = currency ? content[i + currency[0].length] : undefined
      const isCurrencyOpen =
        currency !== null && (currencyAfter === undefined || /[\s,.;:!?)\]}]/.test(currencyAfter))
      if (
        nextCh !== undefined &&
        nextCh !== '$' &&
        !/\s/.test(nextCh) &&
        !isCurrencyOpen
      ) {
        let j = i + 1
        while (j < len) {
          if (content[j] === '\n' && content[j + 1] === '\n') break
          if (
            content[j] === '$' &&
            content[j + 1] !== '$' &&
            !/\s/.test(content[j - 1] ?? '') &&
            !isEscaped(content, j)
          ) {
            const after = content[j + 1]
            if (after === undefined || !/[0-9]/.test(after)) {
              ranges.push([i, j + 1])
              i = j + 1
              closed = true
              break
            }
          }
          j++
        }
      }
      if (closed) continue
      i++
      continue
    }
    i++
  }
  return ranges
}

function isInRanges(index, ranges) {
  for (const [s, e] of ranges) {
    if (index >= s && index < e) return true
    if (s > index) break
  }
  return false
}

function overlapsRanges(start, end, ranges) {
  for (const [s, e] of ranges) {
    if (start < e && end > s) return true
    if (s >= end) break
  }
  return false
}

function splitTargetAndSuffix(raw) {
  const idx = raw.search(/[#^]/)
  if (idx < 0) return { base: raw, suffix: '' }
  return { base: raw.slice(0, idx), suffix: raw.slice(idx) }
}

function getLineNumber(content, index) {
  let line = 1
  for (let i = 0; i < index; i++) {
    if (content.charCodeAt(i) === 10) line++
  }
  return line
}

/**
 * Find the unescaped/table-escaped alias pipe separator inside [[...]].
 * Supports both [[Target|Alias]] and Obsidian table-escaped [[Target\|Alias]].
 */
function findWikiPipe(inner) {
  const pipeIdx = inner.indexOf('|')
  if (pipeIdx < 0) return { pipeIdx: -1, escapedPipe: false }
  if (pipeIdx > 0 && inner[pipeIdx - 1] === '\\' && !isEscaped(inner, pipeIdx - 1)) {
    return { pipeIdx, escapedPipe: true }
  }
  return { pipeIdx, escapedPipe: false }
}

/**
 * Find the `]` matching the `[` at openIdx, honoring nesting and backslash escapes,
 * skipping inline code spans inside the link text. Returns -1 if unmatched or if a
 * newline is reached first (Markdown link text stays on one line).
 */
function findMatchingBracket(content, openIdx) {
  let depth = 0
  let i = openIdx
  while (i < content.length) {
    const ch = content[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '`') {
      let n = 0
      while (content[i + n] === '`') n++
      const ticks = '`'.repeat(n)
      const close = content.indexOf(ticks, i + n)
      if (close !== -1) {
        i = close + n
        continue
      }
      i += n
      continue
    }
    if (ch === '\n') return -1
    if (ch === '[') depth++
    else if (ch === ']') {
      depth--
      if (depth === 0) return i
    }
    i++
  }
  return -1
}

/**
 * Parse a Markdown link destination starting at the `(` after `](`.
 * Supports:
 *  - bare destinations with balanced parentheses (e.g. Question (1).md) and backslash escapes
 *  - angle-bracket destinations <...> containing spaces/parentheses
 *  - optional titles: "title", 'title', or (title) — excluded from the path and preserved verbatim
 * Returns null when no valid destination + closing `)` is present.
 */
function parseMarkdownDestination(content, parenIdx) {
  const len = content.length
  let i = parenIdx + 1
  while (i < len && /[ \t\r\n]/.test(content[i])) i++
  const destStart = i
  if (i >= len) return null

  let angleOpen = ''
  let angleClose = ''
  let rawTarget = ''

  const isTitleStartAt = (idx) => {
    // From a whitespace position, check whether a title begins after the whitespace.
    let k = idx
    while (k < len && /[ \t]/.test(content[k])) k++
    const ch = content[k]
    if (ch === '"' || ch === "'") return { kind: 'quote', index: k }
    if (ch === ')') return { kind: 'close', index: k }
    if (ch !== '(') return null
    // A parenthesized title must be the final group immediately before the link's closing ')'.
    let m = k + 1
    let depth = 1
    while (m < len && depth > 0) {
      if (content[m] === '\\' && m + 1 < len) {
        m += 2
        continue
      }
      if (content[m] === '\n') return null
      if (content[m] === '(') depth++
      else if (content[m] === ')') depth--
      m++
    }
    if (depth !== 0) return null
    while (m < len && /[ \t]/.test(content[m])) m++
    if (content[m] === ')') return { kind: 'paren', index: k }
    return null
  }

  if (content[i] === '<') {
    angleOpen = '<'
    const targetStart = ++i
    while (i < len && content[i] !== '>' && content[i] !== '\n') {
      if (content[i] === '\\' && i + 1 < len) {
        i += 2
        continue
      }
      i++
    }
    if (i >= len || content[i] !== '>') return null
    rawTarget = content.slice(targetStart, i)
    if (!rawTarget) return null
    angleClose = '>'
    i++
  } else {
    const targetStart = i
    let depth = 0
    while (i < len) {
      const ch = content[i]
      if (ch === '\\' && i + 1 < len) {
        i += 2
        continue
      }
      if (ch === '\n') break
      if (ch === '(') {
        depth++
        i++
        continue
      }
      if (ch === ')') {
        if (depth === 0) break
        depth--
        i++
        continue
      }
      if (/\s/.test(ch) && depth === 0) {
        const titleInfo = isTitleStartAt(i)
        if (titleInfo) break
        // Multi-word bare destination (e.g. "Question (1).md"): whitespace is part of the path.
        i++
        continue
      }
      i++
    }
    if (depth !== 0) return null
    rawTarget = content.slice(targetStart, i)
    if (!rawTarget) return null
  }

  let wsStart = i
  while (i < len && /[ \t]/.test(content[i])) i++
  const wsAfterTarget = content.slice(wsStart, i)
  let titlePart = ''
  if (content[i] === '"' || content[i] === "'") {
    const quote = content[i]
    let k = i + 1
    let closed = false
    while (k < len) {
      if (content[k] === '\\' && k + 1 < len) {
        k += 2
        continue
      }
      if (content[k] === quote) {
        closed = true
        k++
        break
      }
      if (content[k] === '\n' && content[k + 1] === '\n') break
      k++
    }
    if (!closed) return null
    titlePart = wsAfterTarget + content.slice(i, k)
    i = k
  } else if (content[i] === '(' && wsAfterTarget.length > 0) {
    let k = i + 1
    let depth = 1
    let closed = false
    while (k < len) {
      if (content[k] === '\\' && k + 1 < len) {
        k += 2
        continue
      }
      if (content[k] === '(') depth++
      else if (content[k] === ')') {
        depth--
        if (depth === 0) {
          closed = true
          k++
          break
        }
      } else if (content[k] === '\n') break
      k++
    }
    if (!closed) return null
    titlePart = wsAfterTarget + content.slice(i, k)
    i = k
  } else {
    // No title; keep any trailing whitespace before the closing ')'.
    titlePart = wsAfterTarget
  }

  while (i < len && /[ \t]/.test(content[i])) i++
  if (content[i] !== ')') return null

  return {
    angleOpen,
    angleClose,
    rawTarget,
    prefixWs: content.slice(parenIdx + 1, destStart),
    close: angleClose + titlePart + ')',
    end: i + 1,
  }
}

/**
 * Parse all Obsidian wiki links, embeds, Markdown links, and Markdown images
 * outside of code blocks/spans and LaTeX math spans.
 * Wiki links are parsed first so Markdown-like syntax inside wiki aliases
 * (e.g. [[Old|see [here](Old.md)]]) is never hijacked by the Markdown scanner.
 * Markdown scanning is bracket-depth aware so nested image-in-link syntax
 * [![alt](Assets/Img.png)](Outer.md) reports BOTH the inner image and the outer link.
 */
export function parseLinks(content) {
  if (typeof content !== 'string' || !content) return []
  const codeRanges = findCodeRanges(content)
  const wikiRanges = []
  const links = []

  // 1. Wiki links and embeds: [[...]] or ![[...]]
  // Scanned manually (instead of a restrictive regex) so aliases may contain single ']'
  // characters such as Markdown links: [[Old|see [here](Old.md)]].
  const wikiStartRe = /!?\[\[/g
  let wm
  while ((wm = wikiStartRe.exec(content)) !== null) {
    const start = wm.index
    const open = wm[0]
    const openLen = open.length
    if (isInRanges(start, codeRanges)) continue
    const closeIdx = content.indexOf(']]', start + openLen)
    if (closeIdx === -1) break
    const inner = content.slice(start + openLen, closeIdx)
    if (!inner || inner.includes('\n') || inner.includes('[[')) {
      wikiStartRe.lastIndex = start + openLen
      continue
    }
    const close = ']]'
    const full = content.slice(start, closeIdx + 2)
    const end = closeIdx + 2
    wikiRanges.push([start, end])

    const embed = open.startsWith('!')
    const { pipeIdx, escapedPipe } = findWikiPipe(inner)
    const rawTarget = pipeIdx < 0 ? inner : escapedPipe ? inner.slice(0, pipeIdx - 1) : inner.slice(0, pipeIdx)
    const alias = pipeIdx < 0 ? null : inner.slice(pipeIdx + 1)
    const { base, suffix } = splitTargetAndSuffix(rawTarget.trim())
    links.push({
      kind: 'wiki',
      embed,
      raw: full,
      open,
      close,
      target: rawTarget,
      base,
      suffix,
      alias,
      escapedPipe,
      line: getLineNumber(content, start),
      start,
      end,
    })
    wikiStartRe.lastIndex = end
  }

  // 2. Markdown links and images: [text](url), [text](<url>), optional titles, nested brackets/images.
  // Scanned at every '[' / '![' so nested image-in-link syntax yields both the inner image and outer link.
  let mi = 0
  while (mi < content.length) {
    const ch = content[mi]
    const isImage = ch === '!' && content[mi + 1] === '['
    const isLink = ch === '['
    if (!isImage && !isLink) {
      mi++
      continue
    }
    const start = mi
    const openBracket = isImage ? mi + 1 : mi
    if (isInRanges(start, codeRanges)) {
      mi++
      continue
    }
    const closeBracket = findMatchingBracket(content, openBracket)
    if (closeBracket === -1 || content[closeBracket + 1] !== '(') {
      mi++
      continue
    }
    const dest = parseMarkdownDestination(content, closeBracket + 1)
    if (!dest) {
      mi++
      continue
    }
    const end = dest.end
    if (overlapsRanges(start, end, codeRanges) || overlapsRanges(start, end, wikiRanges)) {
      mi++
      continue
    }
    const open = content.slice(start, closeBracket + 1) + '(' + dest.prefixWs
    const full = content.slice(start, end)
    const trimmed = dest.rawTarget.trim()
    const { base, suffix } = splitTargetAndSuffix(trimmed)
    links.push({
      kind: 'markdown',
      embed: isImage,
      raw: full,
      open,
      angleOpen: dest.angleOpen,
      angleClose: dest.angleClose,
      close: dest.close,
      target: dest.rawTarget,
      base,
      suffix,
      alias: null,
      escapedPipe: false,
      line: getLineNumber(content, start),
      start,
      end,
      textStart: openBracket,
      textEnd: closeBracket,
    })
    // For images, skip past the parsed span so the '[' at mi+1 is not double-counted.
    // For links, advance one char so nested images/links inside the link text are also found.
    mi = isImage ? end : start + 1
  }

  links.sort((a, b) => a.start - b.start)
  return links
}

export function buildLinkIndex(allPaths) {
  const byExact = new Map()
  const byStem = new Map()
  const byBasename = new Map()
  const notes = new Set()
  const assets = new Set()

  const add = (map, key, val) => {
    const arr = map.get(key)
    if (arr) {
      if (!arr.includes(val)) arr.push(val)
    } else {
      map.set(key, [val])
    }
  }

  for (const raw of allPaths) {
    const p = normSlashes(raw)
    const lower = p.toLowerCase()
    byExact.set(lower, p)
    const isMd = /\.md$/i.test(p)
    if (isMd) {
      notes.add(p)
      const stem = stripMd(p)
      add(byStem, stem.toLowerCase(), p)
      add(byBasename, path.posix.basename(stem).toLowerCase(), p)
    } else {
      assets.add(p)
      add(byStem, lower, p)
      add(byBasename, path.posix.basename(p).toLowerCase(), p)
    }
  }

  return { allPaths: [...notes, ...assets], notes, assets, byExact, byStem, byBasename }
}

export function resolveLink(link, sourceNote, index) {
  const rawBase = link.kind === 'markdown' ? safeDecodeUri(link.base) : link.base
  if (!rawBase) {
    return { status: 'self', target: normSlashes(sourceNote), suffix: link.suffix }
  }
  if (isExternalUrl(rawBase)) {
    return { status: 'external', target: rawBase }
  }

  const baseNorm = normSlashes(rawBase)
  const srcDir = dirOf(sourceNote)

  const checkCandidates = (cand) => {
    const cleaned = path.posix.normalize(cand).replace(/^\/+/, '')
    if (!cleaned || cleaned === '.' || cleaned.startsWith('../')) return null
    const lower = cleaned.toLowerCase()
    if (index.byExact.has(lower)) {
      return { status: 'resolved', target: index.byExact.get(lower), how: 'exact' }
    }
    const stemLower = stripMd(cleaned).toLowerCase()
    const stemMatches = index.byStem.get(stemLower)
    if (stemMatches && stemMatches.length === 1) {
      return { status: 'resolved', target: stemMatches[0], how: 'stem' }
    }
    if (stemMatches && stemMatches.length > 1) {
      return { status: 'ambiguous', candidates: [...stemMatches].sort(), how: 'stem' }
    }
    return null
  }

  if (baseNorm.startsWith('./') || baseNorm.startsWith('../')) {
    const joined = path.posix.join(srcDir || '.', baseNorm)
    const hit = checkCandidates(joined)
    return hit || { status: 'unresolved', raw: rawBase }
  }

  if (link.kind === 'markdown') {
    const relHit = checkCandidates(path.posix.join(srcDir || '.', baseNorm))
    if (relHit) return relHit
    if (baseNorm.startsWith('/')) {
      const rootHit = checkCandidates(baseNorm.slice(1))
      if (rootHit) return rootHit
    }
    const rootHit = checkCandidates(baseNorm)
    if (rootHit) return rootHit
    return { status: 'unresolved', raw: rawBase }
  }

  if (baseNorm.includes('/')) {
    const rootHit = checkCandidates(baseNorm)
    if (rootHit) return rootHit
    if (srcDir) {
      const relHit = checkCandidates(path.posix.join(srcDir, baseNorm))
      if (relHit) return relHit
    }
    return { status: 'unresolved', raw: rawBase }
  }

  const rootHit = checkCandidates(baseNorm)
  if (rootHit && rootHit.status === 'resolved' && rootHit.how === 'exact') {
    return rootHit
  }
  const stemKey = stripMd(baseNorm).toLowerCase()
  const byName = index.byBasename.get(stemKey)
  if (byName && byName.length === 1) {
    return { status: 'resolved', target: byName[0], how: 'basename' }
  }
  if (byName && byName.length > 1) {
    return { status: 'ambiguous', candidates: [...byName].sort(), how: 'basename' }
  }
  if (srcDir) {
    const sibHit = checkCandidates(path.posix.join(srcDir, baseNorm))
    if (sibHit) return sibHit
  }
  if (rootHit) return rootHit
  return { status: 'unresolved', raw: rawBase }
}

export function analyzeLinks(notesMap, allPaths, { path: notePath, folder } = {}) {
  const index = buildLinkIndex(allPaths)
  const outgoing = []
  const backlinks = []
  const unresolved = []
  const ambiguous = []

  const normNote = notePath ? normSlashes(notePath).toLowerCase() : null
  const normFolder = folder ? normSlashes(folder).replace(/\/+$/, '').toLowerCase() : null

  const inScope = (p) => {
    const pl = p.toLowerCase()
    if (normNote) return pl === normNote
    if (normFolder) return pl === normFolder || pl.startsWith(normFolder + '/')
    return true
  }

  const sortedSources = [...notesMap.keys()].sort((a, b) => a.localeCompare(b))
  for (const src of sortedSources) {
    const content = notesMap.get(src)
    const parsed = parseLinks(content)
    for (const link of parsed) {
      const res = resolveLink(link, src, index)
      if (res.status === 'external' || res.status === 'self') continue

      if (res.status === 'resolved') {
        if (inScope(src)) {
          outgoing.push({
            from: src,
            to: res.target,
            line: link.line,
            raw: link.raw,
            kind: link.kind,
            embed: link.embed,
            suffix: link.suffix || undefined,
            alias: link.alias ?? undefined,
          })
        }
        if (inScope(res.target)) {
          backlinks.push({
            from: src,
            to: res.target,
            line: link.line,
            raw: link.raw,
            kind: link.kind,
            embed: link.embed,
            suffix: link.suffix || undefined,
            alias: link.alias ?? undefined,
          })
        }
      } else if (res.status === 'unresolved' && inScope(src)) {
        unresolved.push({
          from: src,
          target: res.raw,
          line: link.line,
          raw: link.raw,
          kind: link.kind,
        })
      } else if (res.status === 'ambiguous' && inScope(src)) {
        ambiguous.push({
          from: src,
          target: link.base,
          candidates: res.candidates,
          line: link.line,
          raw: link.raw,
          kind: link.kind,
        })
      }
    }
  }

  return {
    scope: notePath ? { path: normSlashes(notePath) } : folder ? { folder: normSlashes(folder).replace(/\/+$/, '') } : { vault: true },
    outgoing,
    backlinks,
    unresolved,
    ambiguous,
  }
}

/**
 * Apply link edits, supporting nested edits (e.g. an inner image inside outer link text).
 * Child edits whose range lies inside a link's preserved text are applied within the parent's
 * replacement at the same relative offsets; root edits are then applied back-to-front.
 */
function applyLinkEdits(content, edits) {
  if (edits.length === 0) return content
  const sorted = [...edits].sort((a, b) => a.start - b.start || b.end - a.end)
  const roots = []
  const stack = []
  for (const edit of sorted) {
    while (stack.length && edit.start >= stack[stack.length - 1].end) stack.pop()
    const node = { ...edit, children: [] }
    const parent = stack[stack.length - 1]
    if (parent && edit.end <= parent.end) {
      parent.children.push(node)
    } else {
      roots.push(node)
    }
    stack.push(node)
  }
  const render = (node) => {
    let rep = node.replacement
    if (node.kind === 'markdown' && typeof node.textEnd === 'number') {
      const kids = [...node.children].sort((a, b) => a.start - b.start || b.end - a.end)
      for (let k = kids.length - 1; k >= 0; k--) {
        const child = kids[k]
        if (child.end > node.textEnd) continue
        const relStart = child.start - node.start
        const relEnd = child.end - node.start
        if (relStart >= 0 && relEnd <= rep.length) {
          rep = rep.slice(0, relStart) + render(child) + rep.slice(relEnd)
        }
      }
    }
    return rep
  }
  let out = content
  for (let r = roots.length - 1; r >= 0; r--) {
    const root = roots[r]
    out = out.slice(0, root.start) + render(root) + out.slice(root.end)
  }
  return out
}

function formatLinkReplacement(link, newTargetPath, sourceNoteAfterMove, { preserveRelative, preserveMdExt, preserveBareBasename, urlEncoded }) {
  const isMdTarget = /\.md$/i.test(newTargetPath)
  const srcDir = dirOf(sourceNoteAfterMove)
  let outBase

  if (preserveBareBasename && isMdTarget && link.kind === 'wiki') {
    outBase = path.posix.basename(stripMd(newTargetPath))
  } else if (preserveRelative) {
    const formattedTarget = isMdTarget && !preserveMdExt ? stripMd(newTargetPath) : newTargetPath
    let rel = path.posix.relative(srcDir || '.', formattedTarget)
    if (!rel) rel = path.posix.basename(formattedTarget)
    if (link.kind === 'wiki' && (link.base.startsWith('./') || link.base.startsWith('../')) && !rel.startsWith('./') && !rel.startsWith('../')) {
      rel = './' + rel
    }
    outBase = rel
  } else {
    outBase = isMdTarget && !preserveMdExt ? stripMd(newTargetPath) : newTargetPath
  }

  // Keep literal spaces inside angle-bracketed Markdown destinations <...>
  if (link.kind === 'markdown' && !link.angleOpen && (urlEncoded || /[\s()<>]/.test(outBase))) {
    outBase = encodeMarkdownPath(outBase)
  }

  if (link.kind === 'wiki') {
    const pipe = link.escapedPipe ? '\\|' : '|'
    const aliasPart = link.alias !== null ? pipe + link.alias : ''
    return `${link.open}${outBase}${link.suffix}${aliasPart}${link.close}`
  }
  return `${link.open}${link.angleOpen}${outBase}${link.suffix}${link.close}`
}

export function rewriteLinks(content, sourceNote, oldPath, newPath, options = false) {
  const opts = typeof options === 'boolean' ? { isFolder: options } : options || {}
  const isFolder = Boolean(opts.isFolder)
  const srcBefore = normSlashes(sourceNote)
  const srcAfter = normSlashes(opts.sourceNoteAfter || sourceNote)
  const oldNorm = normSlashes(oldPath).replace(/\/+$/, '')
  const newNorm = normSlashes(newPath).replace(/\/+$/, '')
  const oldLower = oldNorm.toLowerCase()
  const oldStemLower = stripMd(oldNorm).toLowerCase()

  const parsed = parseLinks(content)
  if (parsed.length === 0) return content

  const edits = []

  for (const link of parsed) {
    const decodedBase = link.kind === 'markdown' ? safeDecodeUri(link.base) : link.base
    if (!decodedBase || isExternalUrl(decodedBase)) continue

    const baseNorm = normSlashes(decodedBase)
    const wasUrlEncoded = link.kind === 'markdown' && !link.angleOpen && decodedBase !== link.base
    const hasMdExt = /\.md$/i.test(baseNorm)
    const wasRelative = link.kind === 'markdown' || baseNorm.startsWith('./') || baseNorm.startsWith('../')

    if (opts.vaultIndex) {
      const resolved = resolveLink(link, srcBefore, opts.vaultIndex)
      if (resolved.status !== 'resolved') continue

      const targetLower = resolved.target.toLowerCase()
      const matchesMove =
        targetLower === oldLower || (isFolder && targetLower.startsWith(oldLower + '/'))
      if (!matchesMove) {
        if (srcAfter !== srcBefore && wasRelative && !baseNorm.startsWith('/')) {
          const replacement = formatLinkReplacement(link, resolved.target, srcAfter, {
            preserveRelative: true,
            preserveMdExt: hasMdExt,
            preserveBareBasename: false,
            urlEncoded: wasUrlEncoded,
          })
          if (replacement !== link.raw) edits.push({ start: link.start, end: link.end, replacement, kind: link.kind, textStart: link.textStart, textEnd: link.textEnd })
        }
        continue
      }

      const newTarget = isFolder
        ? newNorm + resolved.target.slice(oldNorm.length)
        : newNorm

      const isBareWiki = link.kind === 'wiki' && !baseNorm.includes('/') && !wasRelative
      let preserveBareBasename = false
      if (isBareWiki && /\.md$/i.test(newTarget)) {
        const newStemBase = path.posix.basename(stripMd(newTarget)).toLowerCase()
        const afterCount = opts.newVaultIndex?.byBasename.get(newStemBase)?.length ?? 1
        preserveBareBasename = afterCount === 1
      }

      const replacement = formatLinkReplacement(link, newTarget, srcAfter, {
        preserveRelative: wasRelative,
        preserveMdExt: hasMdExt,
        preserveBareBasename,
        urlEncoded: wasUrlEncoded,
      })
      if (replacement !== link.raw) edits.push({ start: link.start, end: link.end, replacement, kind: link.kind, textStart: link.textStart, textEnd: link.textEnd })
      continue
    }

    // Standalone rewrite without vaultIndex
    const srcDir = dirOf(srcBefore)
    const baseStem = stripMd(baseNorm)
    let resolved
    if (wasRelative) {
      resolved = path.posix.normalize(path.posix.join(srcDir || '.', baseStem))
    } else {
      resolved = path.posix.normalize(baseStem).replace(/^\/+/, '')
    }

    const resLower = resolved.toLowerCase()
    const matches =
      resLower === oldStemLower ||
      resLower === oldLower ||
      (isFolder && resLower.startsWith(oldLower + '/'))
    if (!matches) continue

    let newTarget = isFolder
      ? newNorm + resolved.slice(oldNorm.length)
      : newNorm
    // Preserve .md extension on folder moves when original link included .md
    if (hasMdExt && !/\.md$/i.test(newTarget)) {
      newTarget += '.md'
    }

    const replacement = formatLinkReplacement(link, newTarget, srcAfter, {
      preserveRelative: wasRelative,
      preserveMdExt: hasMdExt,
      preserveBareBasename: false,
      urlEncoded: wasUrlEncoded,
    })
    if (replacement !== link.raw) edits.push({ start: link.start, end: link.end, replacement, kind: link.kind, textStart: link.textStart, textEnd: link.textEnd })
  }

  if (edits.length === 0) return content
  return applyLinkEdits(content, edits)
}

export function rewriteInboundLinksToTarget(content, hostNote, sourcePath, targetPath, vaultIndex) {
  const srcNorm = normSlashes(sourcePath).toLowerCase()
  const parsed = parseLinks(content)
  if (parsed.length === 0) return content

  const edits = []
  for (const link of parsed) {
    const resolved = resolveLink(link, hostNote, vaultIndex)
    if (resolved.status !== 'resolved') continue
    if (resolved.target.toLowerCase() !== srcNorm) continue

    const decodedBase = link.kind === 'markdown' ? safeDecodeUri(link.base) : link.base
    const wasUrlEncoded = link.kind === 'markdown' && !link.angleOpen && decodedBase !== link.base
    const hasMdExt = /\.md$/i.test(decodedBase)
    const wasRelative = link.kind === 'markdown' || decodedBase.startsWith('./') || decodedBase.startsWith('../')

    const replacement = formatLinkReplacement(link, normSlashes(targetPath), hostNote, {
      preserveRelative: wasRelative,
      preserveMdExt: hasMdExt,
      preserveBareBasename: false,
      urlEncoded: wasUrlEncoded,
    })
    if (replacement !== link.raw) edits.push({ start: link.start, end: link.end, replacement, kind: link.kind, textStart: link.textStart, textEnd: link.textEnd })
  }

  if (edits.length === 0) return content
  return applyLinkEdits(content, edits)
}

/**
 * Rebase relative Markdown links/images and relative wiki links inside `content`
 * when content is moved/merged from `sourceNote` to `targetNote`.
 */
export function rebaseRelativeLinks(content, sourceNote, targetNote, vaultIndex) {
  const srcBefore = normSlashes(sourceNote)
  const srcAfter = normSlashes(targetNote)
  if (dirOf(srcBefore).toLowerCase() === dirOf(srcAfter).toLowerCase()) return content

  const parsed = parseLinks(content)
  if (parsed.length === 0) return content

  const edits = []
  for (const link of parsed) {
    const decodedBase = link.kind === 'markdown' ? safeDecodeUri(link.base) : link.base
    if (!decodedBase || isExternalUrl(decodedBase)) continue
    const baseNorm = normSlashes(decodedBase)
    const wasRelative = link.kind === 'markdown' || baseNorm.startsWith('./') || baseNorm.startsWith('../')
    if (!wasRelative || baseNorm.startsWith('/')) continue

    const resolved = resolveLink(link, srcBefore, vaultIndex)
    if (resolved.status !== 'resolved') continue

    const wasUrlEncoded = link.kind === 'markdown' && !link.angleOpen && decodedBase !== link.base
    const hasMdExt = /\.md$/i.test(baseNorm)

    const replacement = formatLinkReplacement(link, resolved.target, srcAfter, {
      preserveRelative: true,
      preserveMdExt: hasMdExt,
      preserveBareBasename: false,
      urlEncoded: wasUrlEncoded,
    })
    if (replacement !== link.raw) edits.push({ start: link.start, end: link.end, replacement, kind: link.kind, textStart: link.textStart, textEnd: link.textEnd })
  }

  if (edits.length === 0) return content
  return applyLinkEdits(content, edits)
}
