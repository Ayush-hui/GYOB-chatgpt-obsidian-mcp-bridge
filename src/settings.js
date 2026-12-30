import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  isLoopbackHost,
  normalizePublicUrl,
  writeSecureFile,
} from './config.js'

export const CONFIG_FILE_NAME = 'config.json'

export const CONFIG_KEYS = ['vault', 'publicUrl', 'noTunnel', 'port', 'host']

export function getConfigPath(dataDir) {
  return path.join(dataDir, CONFIG_FILE_NAME)
}

function invalidConfig(file, detail) {
  return new Error(`Saved bridge config is invalid (${detail}): ${file}. Run "npm run setup" to fix it, or delete the file.`)
}

function orderedConfig(config) {
  const ordered = {}
  for (const key of CONFIG_KEYS) {
    if (config[key] !== undefined) ordered[key] = config[key]
  }
  return ordered
}

/**
 * Load saved settings from <dataDir>/config.json.
 * Missing file => { config: {}, exists: false }. Invalid file => throws with a fix hint.
 */
export async function loadBridgeConfig(dataDir) {
  const file = getConfigPath(dataDir)
  let raw
  try {
    raw = await fs.readFile(file, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return { config: {}, exists: false, path: file }
    throw err
  }

  let parsed
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
  } catch {
    throw invalidConfig(file, 'not valid JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw invalidConfig(file, 'expected a JSON object')
  }

  const config = {}

  if (parsed.vault !== undefined) {
    if (typeof parsed.vault !== 'string' || !parsed.vault.trim()) {
      throw invalidConfig(file, 'vault must be a folder path')
    }
    const vaultPath = path.resolve(parsed.vault.trim())
    try {
      const stat = await fs.stat(vaultPath)
      if (!stat.isDirectory()) throw new Error('not a directory')
    } catch {
      throw invalidConfig(file, `vault folder does not exist: ${vaultPath}`)
    }
    config.vault = vaultPath
  }

  if (parsed.port !== undefined) {
    if (!Number.isInteger(parsed.port) || parsed.port < 0 || parsed.port > 65535) {
      throw invalidConfig(file, 'port must be a whole number from 0 to 65535')
    }
    config.port = parsed.port
  }

  if (parsed.host !== undefined) {
    if (typeof parsed.host !== 'string' || !isLoopbackHost(parsed.host)) {
      throw invalidConfig(file, 'host must be a loopback address (127.0.0.1, localhost, or ::1)')
    }
    config.host = parsed.host.trim()
  }

  if (parsed.publicUrl !== undefined && parsed.publicUrl !== null) {
    let normalized
    try {
      normalized = normalizePublicUrl(parsed.publicUrl)
    } catch (err) {
      throw invalidConfig(file, err.message)
    }
    if (!normalized) throw invalidConfig(file, 'publicUrl must not be empty')
    const parsedUrl = new URL(normalized)
    if (parsedUrl.username || parsedUrl.password) {
      throw invalidConfig(file, 'publicUrl must not contain a username or password')
    }
    config.publicUrl = normalized
  }

  if (parsed.noTunnel !== undefined) {
    if (typeof parsed.noTunnel !== 'boolean') {
      throw invalidConfig(file, 'noTunnel must be true or false')
    }
    config.noTunnel = parsed.noTunnel
  }


  return { config, exists: true, path: file }
}

/**
 * Merge a patch into saved settings and write it securely.
 * Use { replace: true } to overwrite a corrupt config file.
 */
export async function saveBridgeConfig(dataDir, patch = {}, { replace = false } = {}) {
  const file = getConfigPath(dataDir)
  let current = {}
  if (!replace) {
    current = (await loadBridgeConfig(dataDir)).config
  }
  const next = { ...current }
  const has = (key) => Object.prototype.hasOwnProperty.call(patch, key)

  if (has('vault')) {
    if (patch.vault === null || patch.vault === undefined || String(patch.vault).trim() === '') {
      delete next.vault
    } else {
      const resolved = path.resolve(String(patch.vault).trim())
      let stat
      try {
        stat = await fs.stat(resolved)
      } catch {
        throw new Error(`Vault folder does not exist: ${resolved}`)
      }
      if (!stat.isDirectory()) throw new Error(`Vault path is not a folder: ${resolved}`)
      next.vault = resolved
    }
  }

  if (has('port')) {
    if (patch.port === null || patch.port === undefined) {
      delete next.port
    } else if (!Number.isInteger(patch.port) || patch.port < 0 || patch.port > 65535) {
      throw new Error('Port must be a whole number from 0 to 65535.')
    } else {
      next.port = patch.port
    }
  }

  if (has('host')) {
    if (patch.host === null || patch.host === undefined || String(patch.host).trim() === '') {
      delete next.host
    } else if (!isLoopbackHost(String(patch.host))) {
      throw new Error('Host must be a loopback address: 127.0.0.1, localhost, or ::1.')
    } else {
      next.host = String(patch.host).trim()
    }
  }

  if (has('publicUrl')) {
    if (patch.publicUrl === null || patch.publicUrl === undefined || String(patch.publicUrl).trim() === '') {
      delete next.publicUrl
    } else {
      const normalized = normalizePublicUrl(String(patch.publicUrl))
      if (!normalized) throw new Error('Public URL must be a valid https URL.')
      const parsedUrl = new URL(normalized)
      if (parsedUrl.username || parsedUrl.password) {
        throw new Error('Public URL must not contain a username or password.')
      }
      next.publicUrl = normalized
    }
  }

  if (has('noTunnel')) {
    if (patch.noTunnel === null || patch.noTunnel === undefined) {
      delete next.noTunnel
    } else if (typeof patch.noTunnel !== 'boolean') {
      throw new Error('noTunnel must be true or false.')
    } else {
      next.noTunnel = patch.noTunnel
    }
  }


  const ordered = orderedConfig(next)
  await writeSecureFile(file, JSON.stringify(ordered, null, 2) + '\n', 0o600)
  return { config: ordered, path: file }
}

/**
 * Runtime settings precedence:
 *   CLI flag > environment variable > saved config.json > built-in default.
 */
export function parseBool(value) {
  if (typeof value === 'boolean') return value
  if (typeof value !== 'string') return false
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase())
}

export function resolveSettings({ args = {}, env = process.env, saved = {} } = {}) {
  const envText = (key) => {
    const value = env[key]
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
  }

  const vault = args.vault || envText('OBSIDIAN_VAULT') || saved.vault || null

  let port
  if (args.port !== null && args.port !== undefined) port = args.port
  else if (envText('PORT') !== null) port = Number(envText('PORT'))
  else if (saved.port !== undefined) port = saved.port
  else port = DEFAULT_PORT

  const host = args.host || envText('HOST') || saved.host || DEFAULT_HOST

  const envNoTunnel = envText('NO_TUNNEL')
  const envPublicUrl = envText('PUBLIC_URL')
  let noTunnel
  if (args.local === true) noTunnel = true
  else if (envNoTunnel !== null) noTunnel = parseBool(envNoTunnel)
  else if (args.publicUrl || envPublicUrl) noTunnel = false
  else if (saved.noTunnel === true) noTunnel = true
  else noTunnel = false

  // Local-only mode always wins over a saved/configured public URL so `npm run start:local` stays local.
  const rawPublicUrl = args.publicUrl || envPublicUrl || saved.publicUrl || null
  const publicUrl = noTunnel ? null : rawPublicUrl

  return { vault, port, host, publicUrl, noTunnel }
}

/**
 * Find local Obsidian vaults registered in Obsidian's own config file.
 * Read-only and best effort: missing/broken config returns [].
 */
export async function findObsidianVaults(env = process.env) {
  const home = env.USERPROFILE || env.HOME || os.homedir()
  const candidates = []
  if (env.OBSIDIAN_CONFIG) candidates.push(env.OBSIDIAN_CONFIG)
  if (process.platform === 'win32') {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming')
    candidates.push(path.join(appData, 'obsidian', 'obsidian.json'))
  } else if (process.platform === 'darwin') {
    candidates.push(path.join(home, 'Library', 'Application Support', 'obsidian', 'obsidian.json'))
  } else {
    candidates.push(path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'obsidian', 'obsidian.json'))
  }

  const seen = new Set()
  const found = []
  for (const configFile of candidates) {
    let parsed
    try {
      parsed = JSON.parse(await fs.readFile(configFile, 'utf8'))
    } catch {
      continue
    }
    const vaults = parsed && typeof parsed === 'object' && parsed.vaults && typeof parsed.vaults === 'object'
      ? parsed.vaults
      : {}
    for (const entry of Object.values(vaults)) {
      if (!entry || typeof entry.path !== 'string' || !entry.path.trim()) continue
      const full = path.resolve(entry.path.trim())
      const key = process.platform === 'win32' ? full.toLowerCase() : full
      if (seen.has(key)) continue
      try {
        const stat = await fs.stat(full)
        if (!stat.isDirectory()) continue
      } catch {
        continue
      }
      seen.add(key)
      found.push({
        path: full,
        open: Boolean(entry.open),
        updatedAt: Number.isFinite(entry.ts) ? entry.ts : 0,
      })
    }
  }

  found.sort((a, b) => Number(b.open) - Number(a.open) || b.updatedAt - a.updatedAt || a.path.localeCompare(b.path))
  return found.map(({ path: vaultPath, open }) => ({ path: vaultPath, open }))
}
