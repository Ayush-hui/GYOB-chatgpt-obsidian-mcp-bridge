import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { ensureDir, MAX_IMAGE_BYTES, sha256Hex, writeSecureFile } from './config.js'

const MIME_BY_EXT = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
}

export function detectImageFormat(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return null
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png'
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'jpg'
  if (bytes.subarray(0, 6).toString('ascii') === 'GIF87a' || bytes.subarray(0, 6).toString('ascii') === 'GIF89a') return 'gif'
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp'
  return null
}

export function validateImageBuffer(bytes, fileName) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) {
    throw new Error('Image data is empty or too short')
  }
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new Error(`Image exceeds maximum size of ${MAX_IMAGE_BYTES} bytes`)
  }
  const detected = detectImageFormat(bytes)
  if (!detected) {
    throw new Error('Unsupported or invalid image signature (allowed: PNG, JPEG, GIF, WebP)')
  }
  if (fileName) {
    const ext = path.extname(fileName).slice(1).toLowerCase()
    if (!MIME_BY_EXT[ext]) {
      throw new Error('Unsupported image extension (allowed: .png, .jpg, .jpeg, .gif, .webp)')
    }
    const normExt = ext === 'jpeg' ? 'jpg' : ext
    if (normExt !== detected) {
      throw new Error(`Image signature mismatch: file extension is .${ext} but content is ${detected}`)
    }
  }
  return {
    ext: detected === 'jpg' && fileName?.toLowerCase().endsWith('.jpeg') ? 'jpeg' : detected,
    format: detected,
    mimeType: MIME_BY_EXT[detected],
    size: bytes.length,
    sha256: sha256Hex(bytes),
  }
}

export function decodeBase64Image(base64) {
  if (typeof base64 !== 'string' || !base64.trim()) {
    throw new Error('Invalid image base64 data')
  }
  let raw = base64.trim()
  const dataUrlMatch = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(raw)
  if (dataUrlMatch) raw = dataUrlMatch[1]
  raw = raw.replace(/\s+/g, '')
  if (raw.length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 16 || !/^[A-Za-z0-9+/]*={0,2}$/.test(raw) || raw.length % 4 !== 0) {
    throw new Error('Invalid image base64 data')
  }
  return Buffer.from(raw, 'base64')
}

export function sanitizeImageName(name, fallbackExt = 'png') {
  const MAX_NAME_LEN = 120
  const base = path.basename(String(name || `screenshot.${fallbackExt}`)).replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '-')
  const cleaned = base.replace(/^\.+/, '').replace(/[\s.]+$/, '').trim()
  if (!cleaned) return `screenshot-${Date.now()}.${fallbackExt}`
  const trimEnds = (s) => s.replace(/^[\s.]+/, '').replace(/[\s.]+$/, '')
  const dot = cleaned.lastIndexOf('.')
  const rawExt = dot > 0 ? cleaned.slice(dot + 1).toLowerCase() : ''
  if (rawExt && MIME_BY_EXT[rawExt]) {
    // Known image extension: preserve it and truncate only the stem so total length <= 120.
    if (cleaned.length <= MAX_NAME_LEN) return cleaned
    const suffix = cleaned.slice(dot) // includes the dot and original extension casing
    const maxStem = MAX_NAME_LEN - suffix.length
    const stem = trimEnds(cleaned.slice(0, dot).slice(0, maxStem)) || 'image'
    return `${stem}${suffix}`
  }
  const maxStem = MAX_NAME_LEN - fallbackExt.length - 1
  const stem = trimEnds(cleaned.slice(0, maxStem)) || 'image'
  return `${stem}.${fallbackExt}`
}

export class ImageInbox {
  constructor(dataDir, { writeFile = writeSecureFile } = {}) {
    this.dir = path.join(dataDir, 'inbox')
    this._writeFile = writeFile
  }

  async init() {
    await ensureDir(this.dir, 0o700)
  }

  #assertValidId(id) {
    if (typeof id !== 'string' || !/^[a-f0-9-]{8,64}$/i.test(id)) {
      throw new Error('Invalid inbox_id')
    }
  }

  async add({ name, buffer, base64 }) {
    await this.init()
    const bytes = buffer ? (Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)) : decodeBase64Image(base64)
    const detected = detectImageFormat(bytes)
    if (!detected) {
      throw new Error('Unsupported or invalid image signature (allowed: PNG, JPEG, GIF, WebP)')
    }
    const safeName = sanitizeImageName(name, detected)
    const info = validateImageBuffer(bytes, safeName)
    const id = crypto.randomUUID()
    const fileName = `${id}.${info.ext}`
    const imagePath = path.join(this.dir, fileName)
    const metaPath = path.join(this.dir, `${id}.json`)
    const meta = {
      id,
      name: safeName,
      fileName,
      ext: info.ext,
      format: info.format,
      mimeType: info.mimeType,
      size: info.size,
      sha256: info.sha256,
      createdAt: new Date().toISOString(),
    }
    await this._writeFile(imagePath, bytes, 0o600)
    try {
      await this._writeFile(metaPath, JSON.stringify(meta, null, 2), 0o600)
    } catch (err) {
      // Remove orphan image file if writing sidecar metadata fails
      await fs.rm(imagePath, { force: true }).catch(() => {})
      throw err
    }
    return {
      id: meta.id,
      name: meta.name,
      ext: meta.ext,
      mimeType: meta.mimeType,
      size: meta.size,
      sha256: meta.sha256,
      createdAt: meta.createdAt,
    }
  }

  async list() {
    await this.init()
    const entries = await fs.readdir(this.dir, { withFileTypes: true })
    const items = []
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.json')) continue
      try {
        const meta = JSON.parse(await fs.readFile(path.join(this.dir, e.name), 'utf8'))
        if (!meta?.id || !meta?.fileName) continue
        items.push({
          id: meta.id,
          name: meta.name,
          ext: meta.ext,
          mimeType: meta.mimeType,
          size: meta.size,
          sha256: meta.sha256,
          createdAt: meta.createdAt,
        })
      } catch {}
    }
    items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    return items
  }

  async get(id) {
    this.#assertValidId(id)
    const metaPath = path.join(this.dir, `${id}.json`)
    try {
      return JSON.parse(await fs.readFile(metaPath, 'utf8'))
    } catch (err) {
      if (err.code === 'ENOENT') throw new Error(`Inbox image not found: ${id}`)
      throw err
    }
  }

  async readBytes(id) {
    const meta = await this.get(id)
    const filePath = path.join(this.dir, path.basename(meta.fileName))
    const bytes = await fs.readFile(filePath)
    return { meta, bytes }
  }

  async remove(id) {
    this.#assertValidId(id)
    let fileName = null
    try {
      const meta = JSON.parse(await fs.readFile(path.join(this.dir, `${id}.json`), 'utf8'))
      fileName = meta?.fileName ? path.basename(meta.fileName) : null
    } catch {}
    await fs.rm(path.join(this.dir, `${id}.json`), { force: true })
    if (fileName) {
      await fs.rm(path.join(this.dir, fileName), { force: true })
    }
    return { removed: true, id }
  }
}
