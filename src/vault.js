import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  computeUnifiedLineDiff,
  ensureDir,
  formatDiffText,
  MAX_NOTE_BYTES,
  renameWithRetry,
  sha256Hex,
  writeSecureFile,
} from './config.js'
import { decodeBase64Image, validateImageBuffer } from './inbox.js'
import {
  analyzeLinks,
  findCodeRanges,
  buildLinkIndex,
  parseLinks,
  rebaseRelativeLinks,
  resolveLink,
  rewriteInboundLinksToTarget,
  rewriteLinks,
} from './links.js'

// Keep hashes and disk verification over the original Markdown. Only the editable
// view uses references, resolved exclusively against the version being edited.
const MAX_DISK_BYTES = 16_000_000
const dataImage = /data:image\/[\w.+-]+;base64,[a-z0-9+/]+=*/gi
function compact(text, refs = new Map()) {
  return text.replace(dataImage, url => {
    const key = 'gyob-image:' + sha256Hex(url)
    const entry = refs.get(key) ?? { url, count: 0 }
    entry.count++
    refs.set(key, entry)
    return key
  })
}

function checkSize(raw, view = compact(raw)) {
  if (Buffer.byteLength(raw) > MAX_DISK_BYTES || Buffer.byteLength(view) > MAX_NOTE_BYTES)
    throw new Error('Note exceeds maximum size limit (2 MB text, 16 MB including inline images). Use storage=file for large images.')
}

function restore(view, original) {
  const refs = new Map()
  const before = compact(original, refs)
  const invalid = () => { throw new Error('Preserve each inline image reference unchanged. Re-read the note before editing.') }
  // A detached token would restore bytes as prose and break the Markdown image.
  const embeds = text => {
    const ranges = findCodeRanges(text, { placement: true })
    let i = 0
    return [...text.matchAll(/!\[[^\]\r\n]*\]\((gyob-image:[a-f0-9]{64})\)/g)]
      .filter(({ index }) => {
        while (i < ranges.length && ranges[i][1] <= index) i++
        return i === ranges.length || index < ranges[i][0]
      })
      .map(match => match[1]).sort().join(',')
  }
  if (refs.size && embeds(before) !== embeds(view)) invalid()
  let size = Buffer.byteLength(view)
  const raw = view.replace(/gyob-image:[a-f0-9]{64}/g, key => {
    const entry = refs.get(key)
    if (!entry || --entry.count < 0) invalid()
    size += entry.url.length - key.length
    if (size > MAX_DISK_BYTES) throw new Error('Note exceeds maximum size limit including inline images')
    return entry.url
  })
  if (/gyob-image:/i.test(raw) || [...refs.values()].some(e => e.count)) invalid()
  checkSize(raw)
  return raw
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i
const WINDOWS_INVALID_CHARS = /[<>:"|?*\x00-\x1f\x7f]/
const LOCK_DIR_NAME = '.obsidian-bridge-write-lock'
const TMP_DIR_NAME = '.obsidian-bridge-tmp'
const ALLOWED_IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i

const isMdPath = (p) => typeof p === 'string' && /\.md$/i.test(p)
const stripMd = (p) => p.replace(/\.md$/i, '')

// Folder arguments may carry a single trailing '/'; double slashes or '/' alone still fail validation.
function stripSingleTrailingSlash(name) {
  if (typeof name === 'string' && name.endsWith('/')) {
    const stripped = name.slice(0, -1)
    if (!stripped) throw new Error('Invalid vault path')
    return stripped
  }
  return name
}

/**
 * Resolve a path to its real location even when the leaf (or several trailing segments) do not
 * exist yet: realpath() the longest existing ancestor, then append the missing segments.
 */
async function resolveRealPathWithMissing(targetPath) {
  const resolved = path.resolve(targetPath)
  const missing = []
  let cur = resolved
  for (;;) {
    try {
      const real = await fs.realpath(cur)
      return missing.length === 0 ? real : path.join(real, ...missing.reverse())
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e
      const parent = path.dirname(cur)
      if (parent === cur) return resolved
      missing.push(path.basename(cur))
      cur = parent
    }
  }
}

function toPosix(p) {
  return p.split(path.sep).join('/')
}

function normCase(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p
}

// Always case-insensitive path containment for safety guards (Windows semantics everywhere).
function pathInsideFold(child, parent) {
  const c = path.resolve(child).toLowerCase()
  const pr = path.resolve(parent).toLowerCase()
  if (c === pr) return true
  const prefix = pr.endsWith(path.sep) ? pr : pr + path.sep
  return c.startsWith(prefix)
}

export function extractMetadata(content) {
  const frontmatter = {}
  const tags = new Set()

  let body = content
  if (content.startsWith('---\n') || content.startsWith('---\r\n')) {
    const endIdx = content.search(/\r?\n---(?:\r?\n|$)/)
    if (endIdx > 0) {
      const fmBlock = content.slice(content.indexOf('\n') + 1, endIdx)
      body = content.slice(endIdx)
      let currentListKey = null
      for (const rawLine of fmBlock.split(/\r?\n/)) {
        if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue
        const listItem = /^\s*-\s+(.+)$/.exec(rawLine)
        if (listItem && currentListKey) {
          if (!Array.isArray(frontmatter[currentListKey])) frontmatter[currentListKey] = []
          const val = listItem[1].trim().replace(/^['"]|['"]$/g, '')
          frontmatter[currentListKey].push(val)
          if (currentListKey === 'tags' || currentListKey === 'tag') {
            tags.add(val.replace(/^#/, '').toLowerCase())
          }
          continue
        }
        const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(rawLine)
        if (!kv) {
          currentListKey = null
          continue
        }
        const key = kv[1].toLowerCase()
        const rawVal = kv[2].trim()
        if (!rawVal) {
          frontmatter[key] = []
          currentListKey = key
          continue
        }
        currentListKey = null
        if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
          const items = rawVal
            .slice(1, -1)
            .split(',')
            .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
            .filter(Boolean)
          frontmatter[key] = items
          if (key === 'tags' || key === 'tag') {
            for (const t of items) tags.add(t.replace(/^#/, '').toLowerCase())
          }
        } else {
          const val = rawVal.replace(/^['"]|['"]$/g, '')
          frontmatter[key] = val
          if (key === 'tags' || key === 'tag') {
            for (const t of val.split(/[,\s]+/).filter(Boolean)) {
              tags.add(t.replace(/^#/, '').toLowerCase())
            }
          }
        }
      }
    }
  }

  const stripped = body
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`\n]+`/g, '')
    .replace(/\$\$[\s\S]*?\$\$/g, '')
    .replace(/\$[^$\n]+\$/g, '')
  // Unicode-aware tags: letters/numbers/underscore/hyphen/slash after '#'. Digit-leading tags are
  // valid when they contain a non-digit (e.g. #9709/p1, #2026exam); purely numeric tags are rejected.
  const tagRe = /(?:^|[\s(,;])#([\p{L}\p{N}_][\p{L}\p{N}_/-]*)/gu
  for (const m of stripped.matchAll(tagRe)) {
    const tag = m[1]
    if (/^\d+$/.test(tag)) continue
    tags.add(tag.toLowerCase())
  }

  return { frontmatter, tags: [...tags].sort() }
}

/**
 * Semantic text extractor for frontmatter — avoids JSON punctuation false positives.
 */
function frontmatterSearchTokens(frontmatter) {
  const parts = []
  for (const [k, v] of Object.entries(frontmatter || {})) {
    parts.push(k.toLowerCase())
    if (Array.isArray(v)) {
      for (const item of v) {
        if (item !== null && item !== undefined) parts.push(String(item).toLowerCase())
      }
    } else if (v !== null && v !== undefined) {
      parts.push(String(v).toLowerCase())
    }
  }
  return parts
}

function parseSearchQuery(query) {
  const filters = []
  const terms = []
  const tokenRe = /"([^"]+)"|(\S+)/g
  for (const m of query.matchAll(tokenRe)) {
    const tok = m[1] !== undefined ? m[1] : m[2]
    const quoted = m[1] !== undefined
    if (!quoted) {
      const fMatch = /^(tag|meta|name|path):(.+)$/i.exec(tok)
      if (fMatch) {
        filters.push({ kind: fMatch[1].toLowerCase(), value: fMatch[2] })
        continue
      }
    }
    if (tok) terms.push(tok.toLowerCase())
  }
  return { filters, terms }
}

export class Vault {
  constructor(root, options = {}) {
    this.root = path.resolve(root)
    this.dataDir = options.dataDir ? path.resolve(options.dataDir) : null
    this.lockTimeoutMs = options.lockTimeoutMs ?? 10_000
    this.deadLockGraceMs = options.deadLockGraceMs ?? 2_000
    this.orphanLockGraceMs = options.orphanLockGraceMs ?? 5_000
    this._atomicWriteHook = options._atomicWriteHook || null
    this._createWriteHook = options._createWriteHook || null
    this._recoverDeadLockHook = options._recoverDeadLockHook || null
    this.pending = Promise.resolve()
  }

  async init() {
    this.root = await fs.realpath(this.root)
    const st = await fs.stat(this.root)
    if (!st.isDirectory()) throw new Error('Vault must be a directory')
  }

  get tmpDir() {
    return path.join(this.root, TMP_DIR_NAME)
  }

  get lockDir() {
    return path.join(this.root, LOCK_DIR_NAME)
  }

  async locked(fn) {
    const previous = this.pending
    let release
    this.pending = new Promise((resolve) => {
      release = resolve
    })
    await previous

    const lock = this.lockDir
    const nonce = crypto.randomUUID()
    let acquired = false
    try {
      const deadline = Date.now() + this.lockTimeoutMs
      while (!acquired) {
        try {
          await fs.mkdir(lock)
          acquired = true
          const ownerPayload = JSON.stringify({ pid: process.pid, created: Date.now(), nonce })
          await fs.writeFile(path.join(lock, 'owner.json'), ownerPayload, { flag: 'wx' })
        } catch (e) {
          if (acquired) {
            await fs.rm(lock, { recursive: true, force: true }).catch(() => {})
            acquired = false
            throw e
          }
          if (e.code !== 'EEXIST') throw e
          await this.recoverDeadLock(lock)
          if (Date.now() > deadline) {
            throw new Error('Vault busy: another bridge process holds the write lock')
          }
          await new Promise((r) => setTimeout(r, 35))
        }
      }
      return await fn()
    } finally {
      if (acquired) {
        try {
          const owner = JSON.parse(await fs.readFile(path.join(lock, 'owner.json'), 'utf8'))
          if (owner.nonce === nonce) {
            await fs.rm(lock, { recursive: true, force: true })
          }
        } catch {}
      }
      release()
    }
  }

  /**
   * Hardened TOCTOU-resistant dead/orphan lock recovery:
   * atomically renames the stale lock directory to a unique quarantine path,
   * re-verifies it is still dead/orphan inside quarantine, and removes quarantine.
   * Restores quarantine back to `lock` if a live owner is discovered.
   */
  async recoverDeadLock(lock = this.lockDir) {
    const ownerPath = path.join(lock, 'owner.json')
    const checkStale = async (dirPath) => {
      const op = path.join(dirPath, 'owner.json')
      let raw
      try {
        raw = await fs.readFile(op, 'utf8')
      } catch (e) {
        if (e.code === 'ENOENT') {
          let st
          try {
            st = await fs.stat(dirPath)
          } catch {
            return { stale: false }
          }
          return { stale: Date.now() - st.mtimeMs >= this.orphanLockGraceMs, reason: 'orphan' }
        }
        return { stale: false }
      }

      let owner
      try {
        owner = JSON.parse(raw)
      } catch {
        let st
        try {
          st = await fs.stat(dirPath)
        } catch {
          return { stale: false }
        }
        return { stale: Date.now() - st.mtimeMs >= this.orphanLockGraceMs, reason: 'corrupt' }
      }

      if (
        !Number.isSafeInteger(owner?.pid) ||
        owner.pid <= 0 ||
        !Number.isFinite(owner?.created) ||
        Date.now() - owner.created < this.deadLockGraceMs
      ) {
        return { stale: false }
      }

      try {
        process.kill(owner.pid, 0)
        return { stale: false } // alive
      } catch (e) {
        if (e.code !== 'ESRCH') return { stale: false }
      }
      return { stale: true, reason: 'dead_pid', owner }
    }

    const pre = await checkStale(lock)
    if (!pre.stale) return false

    const quarantine = `${lock}.recovering-${process.pid}-${crypto.randomUUID()}`
    try {
      await fs.rename(lock, quarantine)
    } catch {
      // Another process already moved/removed it
      return false
    }
    if (typeof this._recoverDeadLockHook === 'function') {
      await this._recoverDeadLockHook({ lock, quarantine, pre })
    }

    const post = await checkStale(quarantine)
    if (
      post.stale &&
      (pre.reason !== 'dead_pid' ||
        (post.owner &&
          post.owner.pid === pre.owner.pid &&
          post.owner.created === pre.owner.created &&
          post.owner.nonce === pre.owner.nonce))
    ) {
      await fs.rm(quarantine, { recursive: true, force: true }).catch(() => {})
      return true
    }

    // Unexpected live owner inside quarantine: restore it ONLY if no fresh lock appeared at the
    // original path. A fresh lock created concurrently at `lock` is never overwritten or removed.
    let lockFree = false
    try {
      await fs.lstat(lock)
    } catch (e) {
      if (e.code === 'ENOENT') lockFree = true
    }
    if (lockFree) {
      try {
        await fs.rename(quarantine, lock)
      } catch {
        // Leave quarantine inspectable rather than deleting a potentially live owner
      }
    }
    return false
  }

  validateRelPath(name) {
    if (typeof name !== 'string' || !name) throw new Error('Invalid vault path')
    if (name.includes('\\')) throw new Error('Invalid vault path: backslashes not allowed')
    if (WINDOWS_INVALID_CHARS.test(name)) {
      throw new Error('Invalid vault path: invalid Windows character, colon/ADS, or control character')
    }
    if (path.isAbsolute(name) || path.win32.isAbsolute(name) || name.startsWith('/')) {
      throw new Error('Invalid vault path: absolute paths not allowed')
    }
    const parts = name.split('/')
    for (const seg of parts) {
      if (!seg || seg === '.' || seg === '..') throw new Error('Invalid vault path')
      if (seg.startsWith('.')) throw new Error('Invalid vault path: hidden files/folders prohibited')
      if (seg.endsWith('.') || seg.endsWith(' ')) {
        throw new Error('Invalid vault path: trailing dots or spaces prohibited')
      }
      if (WINDOWS_RESERVED.test(seg)) {
        throw new Error('Invalid vault path: reserved Windows device name prohibited')
      }
    }
    return parts
  }

  async resolve(name, existing = false) {
    const parts = this.validateRelPath(name)
    const full = path.resolve(this.root, ...parts)
    const rootNorm = normCase(this.root)
    const fullNorm = normCase(full)
    if (!fullNorm.startsWith(rootNorm + path.sep)) {
      throw new Error('Outside vault')
    }

    let cur = this.root
    let deepestExisting = this.root
    for (const part of parts) {
      cur = path.join(cur, part)
      try {
        const lst = await fs.lstat(cur)
        if (lst.isSymbolicLink()) throw new Error('Symlinks prohibited')
        deepestExisting = cur
      } catch (e) {
        if (e.code !== 'ENOENT') throw e
      }
    }

    const real = await fs.realpath(deepestExisting)
    const realNorm = normCase(real)
    if (realNorm !== rootNorm && !realNorm.startsWith(rootNorm + path.sep)) {
      throw new Error('Symlinks prohibited: path resolves outside vault')
    }

    if (existing) await fs.stat(full)
    return full
  }

  async #atomicWrite(targetFull, content) {
    if (this._atomicWriteHook) {
      await this._atomicWriteHook(targetFull, content)
    }
    await fs.mkdir(this.tmpDir, { recursive: true })
    const tmpFile = path.join(this.tmpDir, `${process.pid}-${crypto.randomUUID()}.tmp`)
    try {
      const fh = await fs.open(tmpFile, 'wx')
      try {
        await fh.writeFile(content)
        await fh.sync()
      } finally {
        await fh.close()
      }
      await renameWithRetry(tmpFile, targetFull)
    } catch (err) {
      await fs.rm(tmpFile, { force: true }).catch(() => {})
      throw err
    } finally {
      await fs.rmdir(this.tmpDir).catch(() => {})
    }
  }

  /**
   * Exclusive atomic file creation: writes & syncs to hidden tmp file first, then hard-links
   * exclusively to destination (never leaves a partial destination file on failure).
   */
  async #atomicCreateExclusive(targetFull, content) {
    await fs.mkdir(this.tmpDir, { recursive: true })
    const tmpFile = path.join(this.tmpDir, `${process.pid}-${crypto.randomUUID()}.tmp`)
    let destCreated = false
    try {
      const fh = await fs.open(tmpFile, 'wx')
      try {
        await fh.writeFile(content)
        if (this._createWriteHook) await this._createWriteHook(targetFull)
        await fh.sync()
      } finally {
        await fh.close()
      }
      try {
        await fs.link(tmpFile, targetFull)
        destCreated = true
      } catch (linkErr) {
        if (linkErr.code === 'EEXIST') throw linkErr
        // Fallback if filesystem disallows hard links
        const destFh = await fs.open(targetFull, 'wx')
        destCreated = true
        try {
          await destFh.writeFile(content)
          await destFh.sync()
        } finally {
          await destFh.close()
        }
      }
    } catch (err) {
      if (destCreated) {
        await fs.rm(targetFull, { force: true }).catch(() => {})
      }
      throw err
    } finally {
      await fs.rm(tmpFile, { force: true }).catch(() => {})
      await fs.rmdir(this.tmpDir).catch(() => {})
    }
  }

  async #walkVault({ maxDepth = 30, includeAssets = false } = {}) {
    const notes = []
    const assets = []
    const visit = async (dir, depth) => {
      if (depth > maxDepth) return
      const entries = await fs.readdir(dir, { withFileTypes: true })
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const e of entries) {
        if (e.name.startsWith('.') || e.isSymbolicLink()) continue
        const full = path.join(dir, e.name)
        if (e.isDirectory()) {
          await visit(full, depth + 1)
        } else if (e.isFile()) {
          const rel = toPosix(path.relative(this.root, full))
          if (isMdPath(e.name)) notes.push({ rel, full })
          else if (includeAssets) assets.push({ rel, full })
        }
      }
    }
    await visit(this.root, 0)
    return { notes, assets }
  }

  /**
   * Walk upward from `dir` collecting the deepest-first list of directories that do not exist yet.
   * Used to remove newly created empty parent folders when a write/move fails or rolls back.
   */
  async #collectMissingParentDirs(dir) {
    const missing = []
    let d = path.resolve(dir)
    while (d !== this.root && d.startsWith(this.root + path.sep)) {
      try {
        await fs.stat(d)
        break
      } catch (e) {
        if (e.code !== 'ENOENT') break
        missing.push(d)
        d = path.dirname(d)
      }
    }
    return missing
  }

  // rmdir only removes empty directories, so any folder holding files is left untouched.
  async #removeEmptyDirs(dirs) {
    for (const d of dirs) {
      await fs.rmdir(d).catch(() => {})
    }
  }

  async #actualRelPath(rel) {
    const parts = this.validateRelPath(rel)
    let cur = this.root
    const out = []
    for (const part of parts) {
      const entries = await fs.readdir(cur)
      const hit = entries.find((e) => normCase(e) === normCase(part))
      if (!hit) return rel
      out.push(hit)
      cur = path.join(cur, hit)
    }
    return out.join('/')
  }

  async #reviewTree(rel, offset = 0, limit = 0) {
    const hash = crypto.createHash('sha256')
    const entries = []
    let count = 0
    const visit = async dir => {
      const names = await fs.readdir(await this.resolve(dir, true))
      for (const name of names.sort()) {
        const child = dir + '/' + name
        const full = await this.resolve(child, true)
        const st = await fs.lstat(full)
        const folder = st.isDirectory()
        if (!folder && (!st.isFile() || st.nlink !== 1)) throw new Error('Unsafe folder entry')
        const entry = { path: child, type: folder ? 'folder' : isMdPath(child) ? 'note' : 'attachment' }
        if (!folder) {
          const digest = crypto.createHash('sha256')
          const file = await fs.open(full, 'r')
          try {
            for await (const chunk of file.createReadStream({ autoClose: false })) digest.update(chunk)
          } finally {
            await file.close()
          }
          entry.version = digest.digest('hex')
          entry.size = st.size
        }
        hash.update(JSON.stringify(entry) + '\n')
        if (count++ >= offset && entries.length < limit) entries.push(entry)
        if (folder) await visit(child)
      }
    }
    hash.update(JSON.stringify(rel) + '\n')
    await visit(rel)
    return { entries, count, version: hash.digest('hex'), next_offset: offset + entries.length < count ? offset + entries.length : null }
  }

  async inventory(folder = '', offset = 0, limit = 500, review_delete = false) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new Error('Use a nonnegative offset and limit 1–1000')
    }
    if (review_delete) {
      const rel = stripSingleTrailingSlash(folder)
      this.validateRelPath(rel)
      return this.#reviewTree(rel, offset, limit)
    }
    const entries = []
    let seen = 0
    const walk = async (dir) => {
      for (const { path: rel, type, size } of await this.list(dir)) {
        if (seen++ >= offset) {
          if (entries.length === limit) return true
          entries.push({ path: rel, type: type === 'folder' ? type : isMdPath(rel) ? 'note' : 'attachment', size })
        }
        if (type === 'folder' && await walk(rel)) return true
      }
      return false
    }
    const more = await walk(folder)
    return { entries, next_offset: more ? offset + entries.length : null }
  }

  async readMany(paths) {
    if (!Array.isArray(paths) || !paths.length || paths.length > 25 || paths.some(p => typeof p !== 'string')) {
      throw new Error('Supply 1–25 note paths')
    }
    const notes = []
    let remaining = MAX_NOTE_BYTES
    for (const name of paths) {
      const { path, version, size, content } = await this.read(name)
      const cost = Buffer.byteLength(content)
      if (cost > remaining) break
      notes.push({ path, version, size, markdown: content })
      remaining -= cost
    }
    return { notes, remaining: paths.slice(notes.length) }
  }

  async delete(name, expected_version, recursive = false) {
    return this.locked(async () => {
      if (typeof recursive !== 'boolean') throw new Error('recursive must be boolean')
      const rel = stripSingleTrailingSlash(name)
      const source = await this.resolve(rel, true)
      // Reject short-name aliases to hidden Windows directories, including our own trash.
      this.validateRelPath(toPosix(path.relative(this.root, await fs.realpath(source))))
      const stat = await fs.lstat(source)
      const folder = stat.isDirectory()
      if (folder) {
        if (!recursive && (await fs.readdir(source)).length) throw new Error('Nonempty folder requires recursive: true')
        const reviewed = await this.#reviewTree(rel)
        if ((reviewed.count || expected_version !== undefined) && reviewed.version !== expected_version) {
          throw new Error('Folder version conflict. Review inventory with review_delete: true before deleting.')
        }
      } else {
        if (name !== rel || !stat.isFile() || stat.nlink !== 1 || !isMdPath(rel)) throw new Error('Only notes and folders can be deleted')
        if ((await this.read(rel)).version !== expected_version) throw new Error('Version conflict')
      }

      // A hidden sibling on the vault volume allows an atomic rename even when dataDir is on another drive.
      const trashId = crypto.randomUUID()
      const trash = path.join(this.root, '.gyob-trash')
      await fs.mkdir(trash, { recursive: true, mode: 0o700 })
      if ((await fs.lstat(trash)).isSymbolicLink() || normCase(await fs.realpath(trash)) !== normCase(trash)) {
        throw new Error('Unsafe trash directory')
      }
      const archive = path.join(trash, trashId)
      await fs.mkdir(archive, { mode: 0o700 })
      await writeSecureFile(path.join(archive, 'manifest.json'), JSON.stringify({ path: rel, folder, expected_version }), 0o600)
      const target = path.join(archive, 'payload')
      const check = await fs.lstat(await this.resolve(rel, true))
      if (check.ino !== stat.ino || check.mtimeMs !== stat.mtimeMs) throw new Error('Source changed')
      if (!folder && (await this.read(rel)).version !== expected_version) throw new Error('Version conflict')
      await renameWithRetry(source, target)
      const archived = await fs.lstat(target)
      return { path: rel, folder, trashId, archivedTo: toPosix(path.relative(this.root, target)),
        verified: archived.ino === stat.ino && archived.isDirectory() === folder }
    })
  }

  async list(folder = '') {
    // Folder arguments may carry one trailing '/', but '//' and '/' alone stay invalid.
    const cleanFolder = folder ? stripSingleTrailingSlash(folder) : ''
    const dir = cleanFolder ? await this.resolve(cleanFolder, true) : this.root
    const st = await fs.stat(dir)
    if (!st.isDirectory()) throw new Error('Path is not a folder')
    const entries = await fs.readdir(dir, { withFileTypes: true })
    const out = []
    for (const x of entries) {
      if (x.isSymbolicLink() || x.name.startsWith('.')) continue
      const full = path.join(dir, x.name)
      const rel = cleanFolder ? `${cleanFolder}/${x.name}` : x.name
      if (x.isDirectory()) {
        out.push({ name: x.name, path: rel, type: 'folder' })
      } else if (x.isFile()) {
        const fst = await fs.stat(full)
        out.push({ name: x.name, path: rel, type: 'file', size: fst.size })
      }
    }
    out.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'folder' ? -1 : 1
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    })
    return out
  }

  async read(name, raw = false) {
    if (!isMdPath(name)) {
      throw new Error('Only Markdown notes can be read')
    }
    const p = await this.resolve(name, true)
    const st = await fs.stat(p)
    if (!st.isFile()) throw new Error('Path is not a file')
    if (st.size > MAX_DISK_BYTES) throw new Error('Note exceeds maximum size limit')
    const disk = await fs.readFile(p, 'utf8')
    const content = compact(disk)
    checkSize(disk, content)
    const { frontmatter, tags } = extractMetadata(content)
    return {
      path: name,
      content: raw ? disk : content,
      version: sha256Hex(disk),
      size: Buffer.byteLength(disk),
      frontmatter,
      tags,
    }
  }

  async version(name) {
    const content = await fs.readFile(await this.resolve(name, true))
    return sha256Hex(content)
  }

  async search(query, options = {}) {
    if (typeof query !== 'string' || !query.trim()) throw new Error('Query required')
    const limit = Math.max(1, Math.min(200, Number(options.limit) || 50))
    let folderFilter = options.folder ? stripSingleTrailingSlash(options.folder) : ''
    if (folderFilter) {
      const actualFolder = await this.#actualRelPath(folderFilter)
      const sd = await this.resolve(actualFolder, true)
      if (!(await fs.stat(sd)).isDirectory()) throw new Error('Folder not found')
      folderFilter = actualFolder
    }
    // Case-insensitive folder containment (e.g. "formulas" matches "Formulas" on Windows)
    const folderFilterNorm = folderFilter.toLowerCase()

    const { filters, terms } = parseSearchQuery(query)
    if (filters.length === 0 && terms.length === 0) throw new Error('Query required')

    const matches = []
    const { notes } = await this.#walkVault()
    for (const item of notes) {
      if (folderFilterNorm) {
        const relNorm = item.rel.toLowerCase()
        if (relNorm !== folderFilterNorm && !relNorm.startsWith(folderFilterNorm + '/')) continue
      }
      const st = await fs.stat(item.full)
      if (st.size > MAX_DISK_BYTES) continue

      const relLower = item.rel.toLowerCase()
      const fileNameLower = path.posix.basename(item.rel).toLowerCase()
      const content = compact(await fs.readFile(item.full, 'utf8'))
      if (Buffer.byteLength(content) > MAX_NOTE_BYTES) continue
      const contentLower = content.toLowerCase()
      const { frontmatter, tags } = extractMetadata(content)

      let filterOk = true
      const matchedIn = []
      for (const f of filters) {
        const val = f.value.toLowerCase()
        if (f.kind === 'tag') {
          const clean = val.replace(/^#/, '')
          if (!tags.some((t) => t === clean || t.startsWith(clean + '/'))) {
            filterOk = false
            break
          }
          matchedIn.push('tag')
        } else if (f.kind === 'name') {
          if (!fileNameLower.includes(val)) {
            filterOk = false
            break
          }
          matchedIn.push('filename')
        } else if (f.kind === 'path') {
          if (!relLower.includes(val)) {
            filterOk = false
            break
          }
          matchedIn.push('path')
        } else if (f.kind === 'meta') {
          const sepIdx = f.value.search(/[=:]/)
          if (sepIdx < 0) {
            if (!(val in frontmatter)) {
              filterOk = false
              break
            }
          } else {
            const mk = f.value.slice(0, sepIdx).toLowerCase()
            const mv = f.value.slice(sepIdx + 1).toLowerCase()
            const fv = frontmatter[mk]
            if (fv === undefined) {
              filterOk = false
              break
            }
            const fvStr = Array.isArray(fv) ? fv.join(' ').toLowerCase() : String(fv).toLowerCase()
            if (!fvStr.includes(mv)) {
              filterOk = false
              break
            }
          }
          matchedIn.push('frontmatter')
        }
      }
      if (!filterOk) continue

      // Semantic frontmatter tokens (no raw JSON punctuation)
      const metaTokens = [...frontmatterSearchTokens(frontmatter), ...tags]
      let termsOk = true
      let line = null
      let snippet = null
      for (const term of terms) {
        const inName = fileNameLower.includes(term)
        const inPath = relLower.includes(term)
        const inMeta = metaTokens.some((tok) => tok.includes(term))
        const inContentIdx = contentLower.indexOf(term)
        if (!inName && !inPath && !inMeta && inContentIdx < 0) {
          termsOk = false
          break
        }
        if (inName && !matchedIn.includes('filename')) matchedIn.push('filename')
        if (inPath && !inName && !matchedIn.includes('path')) matchedIn.push('path')
        if (inMeta && !matchedIn.includes('frontmatter')) matchedIn.push('frontmatter')
        if (inContentIdx >= 0) {
          if (!matchedIn.includes('content')) matchedIn.push('content')
          if (line === null) {
            line = content.slice(0, inContentIdx).split('\n').length
            const lines = content.split('\n')
            snippet = lines[line - 1]?.slice(0, 240) ?? ''
          }
        }
      }
      if (!termsOk) continue

      if (snippet === null) {
        snippet = content.split('\n').find((l) => l.trim())?.slice(0, 240) || fileNameLower
      }

      matches.push({
        path: item.rel,
        match: matchedIn.join(',') || 'content',
        line: line ?? 1,
        snippet,
        tags,
        frontmatter,
      })
      if (matches.length >= limit) break
    }
    return matches
  }

  async links(options = {}) {
    // Folder filter accepts a single trailing '/'; file path filter stays strict.
    const normalized = { ...options }
    if (normalized.folder) normalized.folder = stripSingleTrailingSlash(normalized.folder)
    if (normalized.path) await this.resolve(normalized.path, true)
    if (normalized.folder) await this.resolve(normalized.folder, true)
    const { notes, assets } = await this.#walkVault({ includeAssets: true })
    const notesMap = new Map()
    const allPaths = []
    for (const n of notes) {
      allPaths.push(n.rel)
      const st = await fs.stat(n.full)
      if (st.size <= MAX_DISK_BYTES) {
        notesMap.set(n.rel, compact(await fs.readFile(n.full, 'utf8')))
      }
    }
    for (const a of assets) allPaths.push(a.rel)
    return analyzeLinks(notesMap, allPaths, normalized)
  }

  async preview(name, content, expected_version) {
    if (!isMdPath(name)) {
      throw new Error('Only Markdown notes can be previewed')
    }
    if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > MAX_NOTE_BYTES) {
      throw new Error('Valid Markdown content required (max 2MB)')
    }
    const full = await this.resolve(name)
    let existing = null
    let existingVersion = null
    try {
      const st = await fs.stat(full)
      if (st.isFile()) {
        if (st.size > MAX_DISK_BYTES) throw new Error('Note exceeds maximum size limit')
        existing = await fs.readFile(full, 'utf8')
        existingVersion = sha256Hex(existing)
      } else {
        throw new Error('Target path is a folder, not a Markdown note')
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }

    const proposed = restore(content, existing ?? '')
    content = compact(proposed)
    if (existing !== null) existing = compact(existing)
    let action
    let conflict = null
    if (existing === null) {
      action = 'create'
    } else if (expected_version && expected_version !== existingVersion) {
      // Stale expected_version is a conflict even when the proposed content equals the current
      // content: the caller based its edit on an older revision and must re-read first.
      action = 'conflict'
      conflict = `Expected version ${expected_version.slice(0, 12)} does not match current version ${existingVersion.slice(0, 12)}`
    } else if (existing === content) {
      action = 'noop'
    } else {
      action = 'update'
    }

    const diff = computeUnifiedLineDiff(existing ?? '', content)
    const { notes, assets } = await this.#walkVault({ includeAssets: true })
    const allPaths = [...notes.map((n) => n.rel), ...assets.map((a) => a.rel)]
    if (!allPaths.some((p) => normCase(p) === normCase(name))) allPaths.push(name)
    const idx = buildLinkIndex(allPaths)
    const outgoingLinks = []
    const unresolvedLinks = []
    const ambiguousLinks = []
    for (const l of parseLinks(content)) {
      const r = resolveLink(l, name, idx)
      if (r.status === 'resolved') outgoingLinks.push({ raw: l.raw, target: r.target })
      else if (r.status === 'unresolved') unresolvedLinks.push({ raw: l.raw, target: r.raw })
      else if (r.status === 'ambiguous') ambiguousLinks.push({ raw: l.raw, candidates: r.candidates })
    }

    return {
      path: name,
      action,
      exists: existing !== null,
      currentVersion: existingVersion,
      proposedVersion: sha256Hex(proposed),
      proposedSize: Buffer.byteLength(proposed, 'utf8'),
      conflict,
      diff,
      diffText: formatDiffText(diff),
      links: { outgoing: outgoingLinks, unresolved: unresolvedLinks, ambiguous: ambiguousLinks },
      mutated: false,
    }
  }

  async create(name, content) {
    return this.locked(() => this.createUnlocked(name, content))
  }

  async createUnlocked(name, content) {
    if (!isMdPath(name) || typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > MAX_NOTE_BYTES) {
      throw new Error('Markdown required')
    }
    restore(content, '')
    const p = await this.resolve(name)
    try {
      const st = await fs.stat(p)
      if (!st.isFile()) throw new Error('Path already exists and is not a file')
      const existing = await fs.readFile(p, 'utf8')
      if (existing === content) {
        const readBack = await this.read(name)
        return { ...readBack, created: false, idempotent: true, verified: true }
      }
      throw new Error(`Note already exists with different content: ${name}`)
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }

    const parentDir = path.dirname(p)
    const missingDirs = await this.#collectMissingParentDirs(parentDir)
    try {
      await fs.mkdir(parentDir, { recursive: true })
      await this.resolve(name)
      await this.#atomicCreateExclusive(p, content)
      const readBack = await this.read(name)
      if (readBack.version !== sha256Hex(content)) throw new Error('Write verification failed')
      return { ...readBack, created: true, verified: true }
    } catch (err) {
      // Failed/aborted create must not leave behind newly created empty parent folders.
      await this.#removeEmptyDirs(missingDirs)
      throw err
    }
  }

  async update(name, content, expected_version) {
    return this.locked(() => this.updateUnlocked(name, content, expected_version))
  }

  async updateUnlocked(name, content, expected_version) {
    if (!isMdPath(name) || typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > MAX_DISK_BYTES || !expected_version) {
      throw new Error('Version and Markdown required')
    }
    const p = await this.resolve(name, true)
    if ((await fs.stat(p)).size > MAX_DISK_BYTES) throw new Error('Note exceeds maximum size limit')
    const original = await fs.readFile(p, 'utf8')
    if (sha256Hex(original) !== expected_version) throw new Error('Version conflict')
    content = restore(content, original)
    await this.#atomicWrite(p, content)
    const readBack = await this.read(name)
    if (readBack.version !== sha256Hex(content)) throw new Error('Write verification failed')
    return { ...readBack, verified: true }
  }

  async patch(name, find, replacement, expected_version) {
    return this.locked(async () => {
      if (typeof find !== 'string' || !find || typeof replacement !== 'string' || !expected_version) {
        throw new Error('Invalid patch: find, replacement, and expected_version required')
      }
      const current = await this.read(name)
      if (current.version !== expected_version) throw new Error('Version conflict')
      const parts = current.content.split(find)
      if (parts.length !== 2) throw new Error(`Patch must match exactly once (found ${parts.length - 1})`)
      return this.updateUnlocked(name, parts[0] + replacement + parts[1], expected_version)
    })
  }

  async append(name, content, expected_version, separator = '\n\n') {
    return this.locked(async () => {
      if (typeof content !== 'string' || !content.length || !expected_version) {
        throw new Error('Content and expected_version required')
      }
      if (typeof separator !== 'string') throw new Error('Separator must be a string')
      const current = await this.read(name)
      if (current.version !== expected_version) throw new Error('Version conflict')
      const next = current.content.length === 0 ? content : current.content.trimEnd() + separator + content
      return this.updateUnlocked(name, next, expected_version)
    })
  }

  async mkdir(name) {
    return this.locked(async () => {
      const cleanName = stripSingleTrailingSlash(name)
      const p = await this.resolve(cleanName)
      let existed = false
      try {
        const st = await fs.stat(p)
        if (!st.isDirectory()) throw new Error('Path already exists and is not a folder')
        existed = true
      } catch (e) {
        if (e.code !== 'ENOENT') throw e
      }
      const missingDirs = existed ? [] : await this.#collectMissingParentDirs(p)
      try {
        await fs.mkdir(p, { recursive: true })
        await this.resolve(cleanName)
      } catch (err) {
        await this.#removeEmptyDirs(missingDirs)
        throw err
      }
      return { path: cleanName, created: !existed, verified: true }
    })
  }

  async move(from, to) {
    return this.locked(() => this.moveUnlocked(from, to))
  }

  async moveUnlocked(from, to) {
    // Folder operands may carry a single trailing '/'. If the source turns out to be a file, the
    // trailing slash is rejected below instead of silently moving the file.
    const fromHadSlash = typeof from === 'string' && from.endsWith('/')
    const toHadSlash = typeof to === 'string' && to.endsWith('/')
    from = stripSingleTrailingSlash(from)
    to = stripSingleTrailingSlash(to)
    // Resolve the actual on-disk casing first so case-insensitive `from` paths work consistently.
    const actualFromInput = await this.#actualRelPath(from)
    const src = await this.resolve(actualFromInput, true)
    const dst = await this.resolve(to)
    const srcNorm = normCase(src)
    const dstNorm = normCase(dst)
    // Case-insensitive containment guards (Windows semantics on every platform).
    const srcFold = src.toLowerCase()
    const dstFold = dst.toLowerCase()
    const sameFold = srcFold === dstFold
    const caseOnlyRename = process.platform === 'win32' && sameFold && src !== dst

    if (!caseOnlyRename) {
      if (sameFold || dstFold.startsWith(srcFold + path.sep)) {
        throw new Error('Cannot move into itself')
      }
      try {
        await fs.stat(dst)
        throw new Error('Destination exists')
      } catch (e) {
        if (e.code !== 'ENOENT') throw e
      }
    } else if (from === to) {
      throw new Error('Cannot move into itself')
    }

    const sourceStat = await fs.stat(src)
    const isFolder = sourceStat.isDirectory()
    if (!isFolder && !sourceStat.isFile()) throw new Error('Unsupported source')
    if (!isFolder && (fromHadSlash || toHadSlash)) {
      throw new Error('File paths must not end with /')
    }
    if (!isFolder) {
      const fromIsMd = isMdPath(from)
      const toIsMd = isMdPath(to)
      if (fromIsMd !== toIsMd) throw new Error('Cannot change note/attachment type when moving')
      if (!fromIsMd && path.extname(from).toLowerCase() !== path.extname(to).toLowerCase()) {
        throw new Error('Cannot change attachment extension when moving')
      }
    }

    const actualFrom = await this.#actualRelPath(from)
    const fromLower = actualFrom.toLowerCase()
    const { notes, assets } = await this.#walkVault({ includeAssets: true })
    const oldPaths = [...notes.map((n) => n.rel), ...assets.map((a) => a.rel)]
    const newPaths = oldPaths.map((p) => {
      const pl = p.toLowerCase()
      if (pl === fromLower) return to
      if (isFolder && pl.startsWith(fromLower + '/')) return to + p.slice(actualFrom.length)
      return p
    })
    const vaultIndex = buildLinkIndex(oldPaths)
    const newVaultIndex = buildLinkIndex(newPaths)

    const affectedNotes = []
    const changes = []
    for (const item of notes) {
      const st = await fs.stat(item.full)
      if (st.size > MAX_DISK_BYTES) continue
      const original = await fs.readFile(item.full, 'utf8')
      const il = item.rel.toLowerCase()
      const sourceNoteAfter =
        il === fromLower
          ? to
          : isFolder && il.startsWith(fromLower + '/')
            ? to + item.rel.slice(actualFrom.length)
            : item.rel
      const rewrite = rewriteLinks(original, item.rel, actualFrom, to, {
        isFolder,
        sourceNoteAfter,
        vaultIndex,
        newVaultIndex,
      })
      if (rewrite !== original || sourceNoteAfter !== item.rel) {
        affectedNotes.push({ path: sourceNoteAfter, version: sha256Hex(rewrite) })
      }
      if (rewrite !== original) {
        checkSize(rewrite)
        changes.push({
          full: item.full,
          relBefore: item.rel,
          relAfter: sourceNoteAfter,
          original,
          rewrite,
        })
      }
    }

    // Concurrency check BEFORE creating any destination directories so an early abort leaves no dirs.
    for (const change of changes) {
      if ((await fs.readFile(change.full, 'utf8')) !== change.original) {
        throw new Error('Link repair conflict: file modified concurrently')
      }
    }

    const missingDirs = await this.#collectMissingParentDirs(path.dirname(dst))
    try {
      await fs.mkdir(path.dirname(dst), { recursive: true })
      await this.resolve(to)

      // Two-step rename for Windows case-only renames
      if (caseOnlyRename) {
        const tempIntermediate = path.join(path.dirname(src), `.obsidian-bridge-case-${crypto.randomUUID()}`)
        await renameWithRetry(src, tempIntermediate)
        try {
          await renameWithRetry(tempIntermediate, dst)
        } catch (e) {
          await renameWithRetry(tempIntermediate, src).catch(() => {})
          throw e
        }
      } else {
        await renameWithRetry(src, dst)
      }

      const written = []
      try {
        for (const change of changes) {
          const fullNorm = normCase(change.full)
          const actual =
            fullNorm === srcNorm
              ? dst
              : isFolder && fullNorm.startsWith(srcNorm + path.sep)
                ? dst + change.full.slice(src.length)
                : change.full
          if ((await fs.readFile(actual, 'utf8')) !== change.original) {
            throw new Error('Link repair conflict: file modified during move')
          }
          await this.#atomicWrite(actual, change.rewrite)
          written.push({ actual, original: change.original })
        }
        for (const note of affectedNotes) {
          note.path = await this.#actualRelPath(note.path)
          if ((await this.version(note.path)) !== note.version) throw new Error('Move verification failed')
        }
      } catch (e) {
        for (const w of written.reverse()) {
          await this.#atomicWrite(w.actual, w.original).catch(() => {})
        }
        if (caseOnlyRename) {
          const tmpBack = path.join(path.dirname(dst), `.obsidian-bridge-case-${crypto.randomUUID()}`)
          await renameWithRetry(dst, tmpBack).catch(() => {})
          await renameWithRetry(tmpBack, src).catch(() => {})
        } else {
          await renameWithRetry(dst, src).catch(() => {})
        }
        throw e
      }
    } catch (err) {
      // Early aborts (mkdir/resolve/rename failure) and rolled-back moves leave no new empty folders.
      await this.#removeEmptyDirs(missingDirs)
      throw err
    }

    return {
      from: actualFrom,
      to,
      isFolder,
      linksRepaired: changes.length,
      affectedPaths: affectedNotes.map(n => n.path),
      affectedNotes,
      errors: [],
      verified: true,
    }
  }

  async addLink(note, target, expected_version, options = {}) {
    return this.locked(() => this.addLinkUnlocked(note, target, expected_version, options))
  }

  async addLinkUnlocked(note, target, expected_version, { subpath = '', alias = '' } = {}) {
    const targetFull = await this.resolve(target, true)
    const targetStat = await fs.stat(targetFull)
    if (!targetStat.isFile()) {
      throw new Error('Link target must be a file, not a folder')
    }
    const current = await this.read(note)
    if (current.version !== expected_version) throw new Error('Version conflict')

    let cleanSubpath = ''
    if (subpath) {
      cleanSubpath = subpath.startsWith('#') || subpath.startsWith('^')
        ? subpath
        : '#' + subpath
      if (/[\]\n|]/.test(cleanSubpath)) throw new Error('Invalid subpath')
    }
    let cleanAlias = ''
    if (alias) {
      if (/[\]\n|]/.test(alias)) throw new Error('Invalid alias')
      cleanAlias = '|' + alias
    }

    const targetRef = stripMd(target)
    const linkText = `[[${targetRef}${cleanSubpath}${cleanAlias}]]`

    // Check only real parsed links outside code blocks and math spans
    const existingLinks = parseLinks(current.content)
    const alreadyLinked = existingLinks.some((l) => {
      if (l.kind !== 'wiki' || l.embed) return false
      return (
        l.base.toLowerCase() === targetRef.toLowerCase() &&
        (l.suffix || '') === cleanSubpath &&
        (l.alias ?? null) === (alias || null)
      )
    })
    if (alreadyLinked) {
      return { ...current, link: linkText, added: false, idempotent: true, verified: true }
    }

    const updated = await this.updateUnlocked(
      note,
      current.content.trimEnd() + '\n\n' + linkText + '\n',
      expected_version,
    )
    return { ...updated, link: linkText, added: true }
  }

  async image(name, note, expected_version, source = {}) {
    return this.locked(() => this.imageUnlocked(name, note, expected_version, source))
  }

  async imageUnlocked(name, note, expected_version, { base64, bytes: rawBytes, insert_after, storage = 'inline' } = {}) {
    if (!['inline', 'file'].includes(storage)) throw new Error('Invalid image storage')
    const bytes = rawBytes ? (Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes)) : decodeBase64Image(base64)
    const info = validateImageBuffer(bytes, name)
    name ||= 'image.' + info.ext
    let filename = this.validateRelPath(name).at(-1)
    if (/[#^\[\]]/.test(filename)) throw new Error('Invalid Obsidian embed filename')
    this.validateRelPath(note)
    name = path.posix.join(path.posix.dirname(note), filename)
    if (!ALLOWED_IMAGE_EXT.test(name)) throw new Error('Unsupported image extension')
    const current = await this.read(note)
    if (current.version !== expected_version) throw new Error('Version conflict')

    let at = current.content.length
    let start = at
    if (insert_after !== undefined) {
      if (typeof insert_after !== 'string' || !insert_after.trim() || /[\r\n]/.test(insert_after)) {
        throw new Error('Expected one complete image anchor line')
      }
      const hits = [...current.content.matchAll(/^[^\r\n]+/gm)].filter(m => m[0] === insert_after)
      if (hits.length !== 1) throw new Error('Expected one unique image anchor line')
      start = hits[0].index
      at = start + insert_after.length
      if (/^(?:    |\t)/.test(insert_after)) throw new Error('Unsafe image placement inside indented code')
    }
    // Extend EOF so an unterminated block includes the append position.
    const ranges = findCodeRanges(current.content + '\n\n', { placement: true })
    // A closing fence consumes its newline. Check the following blank line for appends.
    if (insert_after === undefined) start++
    if (ranges.some(([a, b]) => a <= at && b > start)) throw new Error('Unsafe image placement in protected Markdown')

    if (storage === 'inline') {
      const markdown = '![image](data:' + info.mimeType + ';base64,' + bytes.toString('base64') + ')'
      const embed = compact(markdown)
      const suffix = current.content.slice(at)
      const duplicate = insert_after === undefined
        ? current.content.trimEnd().endsWith(embed)
        : suffix.trimStart().startsWith(embed)
      const metadata = { storage, embed, image: info, embedAdded: !duplicate }
      if (duplicate) return { ...current, ...metadata, verified: true, idempotent: true }
      const nl = current.content.includes('\r\n') ? '\r\n' : '\n'
      const proposed = current.content.slice(0, at) + nl.repeat(2) + markdown + nl + suffix
      return { ...await this.updateUnlocked(note, proposed, expected_version), ...metadata }
    }

    // A new duplicate basename could also redirect older bare embeds elsewhere.
    const { assets } = await this.#walkVault({ includeAssets: true, maxDepth: Infinity })
    const paths = new Set(assets.map(a => a.rel.toLowerCase()))
    const basenames = new Set(assets.map(a => path.posix.basename(a.rel).toLowerCase()))
    const ext = path.posix.extname(filename)
    const stem = filename.slice(0, -ext.length)
    for (let n = 2; basenames.has(filename.toLowerCase()) && !paths.has(name.toLowerCase()); n++) {
      filename = stem + '-' + n + ext
      name = path.posix.join(path.posix.dirname(note), filename)
    }
    const duplicate = assets.some(a => a.rel.toLowerCase() !== name.toLowerCase() &&
      path.posix.basename(a.rel).toLowerCase() === filename.toLowerCase())
    const base = duplicate ? './' + filename : filename
    const p = await this.resolve(name)
    let createdAsset = false
    let deduped = false
    const embed = `![[${base}]]`
    const prefix = current.content.slice(0, at)
    const suffix = current.content.slice(at)
    const matches = l => l.kind === 'wiki' && l.embed && (l.base === base || l.base === './' + filename || (name.includes('/') && l.base === name))
    const alreadyEmbedded = parseLinks(current.content).some(l => matches(l) && !ranges.some(([a, b]) => a <= l.start && l.start < b) &&
      (insert_after === undefined || (l.start >= at && !current.content.slice(at, l.start).trim())))
    const newline = current.content.includes('\r\n') ? '\r\n' : '\n'
    const proposed = prefix + newline.repeat(2) + embed + newline + suffix
    if (!alreadyEmbedded && !parseLinks(proposed).some(l => matches(l) && l.start === at + 2 * newline.length)) {
      throw new Error('Placement must be outside code and math')
    }

    try {
      const existingBytes = await fs.readFile(p)
      const existingHash = sha256Hex(existingBytes)
      if (existingHash === info.sha256) {
        deduped = true
      } else {
        throw new Error(`Image asset already exists with different content: ${name}`)
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
      await this.resolve(name)
      await this.#atomicCreateExclusive(p, bytes)
      createdAsset = true
    }

    try {
      let noteResult
      if (alreadyEmbedded) {
        noteResult = { ...current, verified: true, embedAdded: false, idempotent: true }
      } else {
        const updated = await this.updateUnlocked(
          note,
          proposed,
          expected_version,
        )
        noteResult = { ...updated, embedAdded: true }
      }
      return {
        ...noteResult,
        storage,
        embed,
        asset: {
          path: name,
          sha256: info.sha256,
          size: info.size,
          mimeType: info.mimeType,
          created: createdAsset,
          deduped,
        },
      }
    } catch (err) {
      if (createdAsset) {
        // Leave the asset intact if the note committed before verification failed or another editor changed it.
        try {
          const latest = await this.read(note)
          if (latest.version === current.version && sha256Hex(await fs.readFile(await this.resolve(name, true))) === info.sha256) {
            await fs.unlink(p)
          }
        } catch { /* Preserve uncertain state for recovery. */ }
      }
      throw err
    }
  }

  async merge(source, target, expected_version_source, expected_version_target) {
    return this.locked(() =>
      this.mergeUnlocked(source, target, expected_version_source, expected_version_target),
    )
  }

  async mergeUnlocked(source, target, expected_version_source, expected_version_target) {
    if (!source || !target) {
      throw new Error('Source and target must be distinct Markdown notes')
    }
    if (!expected_version_source || !expected_version_target) {
      throw new Error('expected_version_source and expected_version_target are required')
    }
    if (!this.dataDir) {
      throw new Error('Vault dataDir is required for merge archiving outside live vault')
    }

    // Refuse dataDir inside live vault root (resolved + case-insensitive containment).
    // The dataDir (or a nonexistent child of it) may sit behind a junction/symlink alias, so resolve
    // the real path of the longest existing ancestor and append any missing segments. Must reject
    // BEFORE creating anything (no trash dirs, no writes).
    const realDataDir = await resolveRealPathWithMissing(this.dataDir)
    if (pathInsideFold(realDataDir, this.root) || pathInsideFold(this.dataDir, this.root)) {
      throw new Error('dataDir must be outside the live vault root for recoverable merge archiving')
    }

    const srcPath = await this.resolve(source, true)
    const dstPath = await this.resolve(target, true)
    // B8: Case-insensitive same-file check
    if (srcPath.toLowerCase() === dstPath.toLowerCase()) {
      throw new Error('Source and target must be distinct Markdown notes')
    }

    const actualSource = await this.#actualRelPath(source)
    const actualTarget = await this.#actualRelPath(target)
    const srcNote = await this.read(actualSource, true)
    const dstNote = await this.read(actualTarget, true)

    if (srcNote.version !== expected_version_source) {
      throw new Error(`Version conflict on source note: ${actualSource}`)
    }
    if (dstNote.version !== expected_version_target) {
      throw new Error(`Version conflict on target note: ${actualTarget}`)
    }

    const { notes, assets } = await this.#walkVault({ includeAssets: true })
    const allPaths = [...notes.map((n) => n.rel), ...assets.map((a) => a.rel)]
    const vaultIndex = buildLinkIndex(allPaths)

    // B1: Rebase relative links/images in appended source content when folders differ,
    // AND rewrite links to source that already exist inside target OR appended source!
    const rebasedSource = rebaseRelativeLinks(srcNote.content, actualSource, actualTarget, vaultIndex)
    const rewrittenSource = rewriteInboundLinksToTarget(rebasedSource, actualTarget, actualSource, actualTarget, vaultIndex)
    const rewrittenTargetBody = rewriteInboundLinksToTarget(dstNote.content, actualTarget, actualSource, actualTarget, vaultIndex)

    const mergeTimestamp = new Date().toISOString()
    const sourceTitle = path.posix.basename(stripMd(actualSource))
    const mergedContent =
      rewrittenTargetBody.trimEnd() +
      `\n\n---\n\n<!-- obsidian-bridge:merged-from path="${actualSource}" sha256="${srcNote.version}" at="${mergeTimestamp}" -->\n\n## Merged from: ${sourceTitle}\n\n` +
      rewrittenSource

    checkSize(mergedContent)
    const linkChanges = []
    for (const item of notes) {
      const il = item.rel.toLowerCase()
      if (il === actualSource.toLowerCase() || il === actualTarget.toLowerCase()) continue
      const st = await fs.stat(item.full)
      if (st.size > MAX_DISK_BYTES) continue
      const original = await fs.readFile(item.full, 'utf8')
      const rewritten = rewriteInboundLinksToTarget(original, item.rel, actualSource, actualTarget, vaultIndex)
      if (rewritten !== original) {
        checkSize(rewritten)
        linkChanges.push({ full: item.full, rel: item.rel, original, rewritten })
      }
    }

    const trashId = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
    const trashDir = path.join(this.dataDir, 'trash', trashId)
    await ensureDir(trashDir, 0o700)
    // Defense in depth: a junction/symlink planted inside dataDir must not redirect the archive into the vault.
    const realTrashDir = await fs.realpath(trashDir)
    if (pathInsideFold(realTrashDir, this.root)) {
      await fs.rmdir(trashDir).catch(() => {})
      throw new Error('dataDir archive location resolves inside the live vault root; merge aborted')
    }
    const archivedNotePath = path.join(trashDir, path.basename(actualSource))
    await writeSecureFile(archivedNotePath, srcNote.content, 0o600)
    const archivedHash = sha256Hex(await fs.readFile(archivedNotePath, 'utf8'))
    if (archivedHash !== srcNote.version) {
      await fs.rm(trashDir, { recursive: true, force: true }).catch(() => {})
      throw new Error('Archive verification failed; merge aborted')
    }
    const manifest = {
      source: actualSource,
      target: actualTarget,
      sourceSha256: srcNote.version,
      targetSha256Before: dstNote.version,
      mergedAt: mergeTimestamp,
      archivedFile: path.basename(actualSource),
      rewrittenNotes: linkChanges.map((c) => c.rel),
      targetSelfLinksRewritten: rewrittenTargetBody !== dstNote.content,
      sourceLinksRebased: rebasedSource !== srcNote.content,
    }
    await writeSecureFile(path.join(trashDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 0o600)

    const operations = []
    const writtenFiles = []
    let sourceRemoved = false

    try {
      if ((await this.version(actualTarget)) !== expected_version_target) {
        throw new Error(`Version conflict on target note: ${actualTarget}`)
      }
      await this.#atomicWrite(dstPath, mergedContent)
      writtenFiles.push({ full: dstPath, original: dstNote.content })
      operations.push({ op: 'update_target', path: actualTarget, ok: true })

      for (const ch of linkChanges) {
        if ((await fs.readFile(ch.full, 'utf8')) !== ch.original) {
          throw new Error(`Link rewrite conflict on ${ch.rel}`)
        }
        await this.#atomicWrite(ch.full, ch.rewritten)
        writtenFiles.push({ full: ch.full, original: ch.original })
        operations.push({ op: 'rewrite_links', path: ch.rel, ok: true })
      }

      if ((await this.version(actualSource)) !== expected_version_source) {
        throw new Error(`Version conflict on source note: ${actualSource}`)
      }
      await fs.rm(srcPath)
      sourceRemoved = true
      operations.push({ op: 'archive_source', path: actualSource, archivedTo: archivedNotePath, ok: true })
    } catch (err) {
      for (const wf of writtenFiles.reverse()) {
        await this.#atomicWrite(wf.full, wf.original).catch(() => {})
      }
      if (sourceRemoved) {
        await this.#atomicWrite(srcPath, srcNote.content).catch(() => {})
      }
      await fs.rm(trashDir, { recursive: true, force: true }).catch(() => {})
      throw new Error(`Merge failed and rolled back: ${err.message}`)
    }

    const verifiedTarget = await this.read(actualTarget, true)
    const postLinks = await this.links({ path: actualTarget })
    const linksRepaired = linkChanges.length + (rewrittenTargetBody !== dstNote.content ? 1 : 0)
    return {
      source: actualSource,
      target: actualTarget,
      archivedTo: archivedNotePath,
      trashId,
      mergedVersion: verifiedTarget.version,
      content: compact(verifiedTarget.content),
      linksRepaired,
      unresolvedAfterMerge: postLinks.unresolved,
      affectedPaths: [actualTarget, ...linkChanges.map((c) => c.rel), actualSource],
      operations,
      verified: verifiedTarget.content === mergedContent,
    }
  }
}
