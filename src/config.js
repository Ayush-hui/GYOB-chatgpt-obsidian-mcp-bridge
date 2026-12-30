import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_PORT = 8765
export const DEFAULT_HOST = '127.0.0.1'
export const MAX_NOTE_BYTES = 2_000_000
export const MAX_IMAGE_BYTES = 10_000_000
export const MAX_REQUEST_BYTES = 15_000_000

// Excludes api./www.trycloudflare.com, host prefixes/suffixes (foo-https://, :port, .evil),
// and matches only valid quick-tunnel hosts.
export const TRY_CLOUDFLARE_RE = /(?<![A-Za-z0-9_.-])https:\/\/(?!api\.|www\.)([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)\.trycloudflare\.com(?![A-Za-z0-9.:-])/i

export function extractQuickTunnelUrl(text) {
  if (typeof text !== 'string' || !text) return null
  const re = new RegExp(TRY_CLOUDFLARE_RE.source, 'gi')
  for (const m of text.matchAll(re)) {
    const sub = m[1].toLowerCase()
    if (sub === 'api' || sub === 'www') continue
    return m[0]
  }
  return null
}

export function getDefaultDataDir() {
  if (process.env.BRIDGE_DATA_DIR) {
    return path.resolve(process.env.BRIDGE_DATA_DIR)
  }
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    return path.join(base, 'obsidian-bridge')
  }
  return path.join(os.homedir(), '.obsidian-bridge')
}

export async function ensureDir(dir, mode = 0o700) {
  await fs.mkdir(dir, { recursive: true, mode })
  if (process.platform !== 'win32') {
    await fs.chmod(dir, mode).catch(() => {})
  }
  return dir
}

export async function writeSecureFile(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath)
  await ensureDir(dir, 0o700)
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomUUID()}`
  try {
    const fh = await fs.open(tmp, 'wx', mode)
    try {
      await fh.writeFile(content)
      await fh.sync()
    } finally {
      await fh.close()
    }
    await renameWithRetry(tmp, filePath)
    if (process.platform !== 'win32') {
      await fs.chmod(filePath, mode).catch(() => {})
    }
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

export async function renameWithRetry(src, dst, retries = 5) {
  for (let i = 0; i <= retries; i++) {
    try {
      await fs.rename(src, dst)
      return
    } catch (err) {
      const transient = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')
      if (!transient || i === retries) throw err
      await new Promise((r) => setTimeout(r, 25 * (i + 1)))
    }
  }
}

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex')
}

export function sha256Base64Url(input) {
  return crypto.createHash('sha256').update(input).digest('base64url')
}

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url')
}

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export function normalizePublicUrl(raw) {
  if (!raw || typeof raw !== 'string') return null
  const u = new URL(raw.trim())
  if (u.protocol === 'http:') {
    // Plain http is allowed ONLY for loopback hosts (local tests/dev); remote transport must be https.
    if (!isLoopbackHost(u.hostname)) {
      throw new Error('PUBLIC_URL must use https for non-loopback hosts (http is allowed only for 127.0.0.1, localhost, or ::1)')
    }
  } else if (u.protocol !== 'https:') {
    throw new Error('PUBLIC_URL must use https (http is allowed only for loopback hosts)')
  }
  if (u.pathname && u.pathname !== '/') {
    u.pathname = u.pathname.replace(/\/+$/, '')
  } else {
    u.pathname = ''
  }
  u.search = ''
  u.hash = ''
  return u.toString().replace(/\/+$/, '')
}

export function isLoopbackHost(host) {
  if (!host || typeof host !== 'string') return false
  const normalized = host.trim().toLowerCase()
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1' || normalized === '[::1]'
}

export function extractHostname(hostHeader) {
  if (!hostHeader || typeof hostHeader !== 'string') return ''
  const trimmed = hostHeader.trim()
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']')
    return end >= 0 ? trimmed.slice(0, end + 1).toLowerCase() : ''
  }
  const colon = trimmed.indexOf(':')
  return (colon >= 0 ? trimmed.slice(0, colon) : trimmed).toLowerCase()
}

export function isSameExactOrigin(originHeader, expectedBaseUrl) {
  if (!originHeader || !expectedBaseUrl) return false
  try {
    const got = new URL(originHeader)
    const exp = new URL(expectedBaseUrl)
    return got.protocol === exp.protocol && got.hostname.toLowerCase() === exp.hostname.toLowerCase() && got.port === exp.port
  } catch {
    return false
  }
}

export function isLocalAdminRequest(req) {
  const hostHeader = req.headers.host
  const hostname = extractHostname(hostHeader)
  if (!isLoopbackHost(hostname)) return false
  // Refuse requests arriving via reverse proxy / Cloudflare tunnel even if Host is spoofed
  const proxyHeaders = [
    'cf-connecting-ip',
    'cf-ray',
    'cf-visitor',
    'x-forwarded-for',
    'x-forwarded-host',
    'x-real-ip',
    'forwarded',
  ]
  for (const h of proxyHeaders) {
    if (req.headers[h]) return false
  }
  // Ensure actual socket peer is loopback when present
  const remote = req.socket?.remoteAddress
  if (remote && remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
    return false
  }
  return true
}

export function extractClientIp(req) {
  const cf = req.headers['cf-connecting-ip']
  const cfRay = req.headers['cf-ray']
  // Trust Cloudflare's client IP header only when Cloudflare's ray header is also present.
  if (typeof cf === 'string' && cf.trim() && typeof cfRay === 'string' && cfRay.trim()) {
    return cf.trim().slice(0, 64)
  }
  const xff = req.headers['x-forwarded-for']
  if (typeof xff === 'string' && xff.trim()) {
    // Use the rightmost (proxy-appended) address; leftmost entries are client-spoofable.
    const parts = xff.split(',').map((s) => s.trim()).filter(Boolean)
    if (parts.length > 0) return parts[parts.length - 1].slice(0, 64)
  }
  return String(req.socket?.remoteAddress || 'unknown').slice(0, 64)
}

export class RateLimiter {
  constructor({ maxRequests = 60, windowMs = 60_000, maxKeys = 5000 } = {}) {
    this.maxRequests = maxRequests
    this.windowMs = windowMs
    this.maxKeys = maxKeys
    this.buckets = new Map()
  }

  allow(key, now = Date.now()) {
    const k = String(key || 'unknown')
    let entry = this.buckets.get(k)
    if (!entry || now - entry.windowStart >= this.windowMs) {
      if (this.buckets.size >= this.maxKeys) {
        for (const [bk, bv] of this.buckets) {
          if (now - bv.windowStart >= this.windowMs) this.buckets.delete(bk)
        }
        if (this.buckets.size >= this.maxKeys) {
          const first = this.buckets.keys().next().value
          if (first !== undefined) this.buckets.delete(first)
        }
      }
      entry = { windowStart: now, count: 1 }
      this.buckets.set(k, entry)
      return true
    }
    entry.count += 1
    return entry.count <= this.maxRequests
  }
}

export function isPathInside(childPath, parentPath) {
  const c = path.resolve(childPath)
  const p = path.resolve(parentPath)
  const cNorm = process.platform === 'win32' ? c.toLowerCase() : c
  const pNorm = process.platform === 'win32' ? p.toLowerCase() : p
  if (cNorm === pNorm) return true
  const prefix = pNorm.endsWith(path.sep) ? pNorm : pNorm + path.sep
  return cNorm.startsWith(prefix)
}

export function resolveCloudflaredBinary(env = process.env) {
  if (env.CLOUDFLARED_BIN) {
    if (fsSync.existsSync(env.CLOUDFLARED_BIN)) return env.CLOUDFLARED_BIN
    return null
  }
  // Check PATH
  const pathEnv = env.PATH || env.Path || ''
  const pathExts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : ['']
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue
    for (const ext of pathExts) {
      const candidate = path.join(dir, 'cloudflared' + ext)
      try {
        if (fsSync.existsSync(candidate) && fsSync.statSync(candidate).isFile()) {
          return candidate
        }
      } catch {}
    }
  }
  // Check %USERPROFILE%\.t3\tools\cloudflared\...\cloudflared(.exe)
  const home = env.USERPROFILE || env.HOME || os.homedir()
  const t3Dir = path.join(home, '.t3', 'tools', 'cloudflared')
  try {
    if (fsSync.existsSync(t3Dir)) {
      const found = []
      const walk = (d, depth = 0) => {
        if (depth > 4) return
        for (const entry of fsSync.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, entry.name)
          if (entry.isDirectory()) walk(full, depth + 1)
          else if (entry.isFile() && /^cloudflared(\.exe)?$/i.test(entry.name)) {
            found.push(full)
          }
        }
      }
      walk(t3Dir)
      if (found.length > 0) {
        found.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
        return found[0]
      }
    }
  } catch {}
  return null
}

export function computeUnifiedLineDiff(oldText, newText, maxLines = 200) {
  const oldLines = oldText === null || oldText === undefined ? [] : oldText.replaceAll('\r\n', '\n').split('\n')
  const newLines = newText === null || newText === undefined ? [] : newText.replaceAll('\r\n', '\n').split('\n')

  if (oldText === newText) {
    return { identical: true, added: 0, removed: 0, lines: [], truncated: false }
  }

  let prefix = 0
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++
  }
  let oldEnd = oldLines.length
  let newEnd = newLines.length
  while (oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--
    newEnd--
  }

  const oldMid = oldLines.slice(prefix, oldEnd)
  const newMid = newLines.slice(prefix, newEnd)

  const lines = []
  let added = 0
  let removed = 0
  const ctx = 3

  const ctxStart = Math.max(0, prefix - ctx)
  for (let i = ctxStart; i < prefix; i++) {
    lines.push({ type: 'context', oldLine: i + 1, newLine: i + 1, text: oldLines[i] })
  }

  if (oldMid.length * newMid.length <= 250_000) {
    const m = oldMid.length
    const n = newMid.length
    const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1))
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (oldMid[i] === newMid[j]) dp[i][j] = dp[i + 1][j + 1] + 1
        else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1]
      }
    }
    let i = 0
    let j = 0
    while (i < m || j < n) {
      if (i < m && j < n && oldMid[i] === newMid[j]) {
        lines.push({ type: 'context', oldLine: prefix + i + 1, newLine: prefix + j + 1, text: oldMid[i] })
        i++
        j++
      } else if (j < n && (i === m || dp[i][j + 1] >= dp[i + 1][j])) {
        lines.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: newMid[j] })
        added++
        j++
      } else {
        lines.push({ type: 'remove', oldLine: prefix + i + 1, newLine: null, text: oldMid[i] })
        removed++
        i++
      }
    }
  } else {
    for (let i = 0; i < oldMid.length; i++) {
      lines.push({ type: 'remove', oldLine: prefix + i + 1, newLine: null, text: oldMid[i] })
      removed++
    }
    for (let j = 0; j < newMid.length; j++) {
      lines.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: newMid[j] })
      added++
    }
  }

  const ctxEnd = Math.min(oldLines.length, oldEnd + ctx)
  for (let i = oldEnd; i < ctxEnd; i++) {
    lines.push({ type: 'context', oldLine: i + 1, newLine: newEnd + (i - oldEnd) + 1, text: oldLines[i] })
  }

  const truncated = lines.length > maxLines
  return {
    identical: false,
    added,
    removed,
    lines: truncated ? lines.slice(0, maxLines) : lines,
    truncated,
  }
}

export function formatDiffText(diff) {
  if (!diff || diff.identical) return '(no changes)'
  const out = diff.lines.map((l) => {
    if (l.type === 'add') return `+ ${l.text}`
    if (l.type === 'remove') return `- ${l.text}`
    return `  ${l.text}`
  })
  if (diff.truncated) out.push('... (diff truncated)')
  return out.join('\n')
}
