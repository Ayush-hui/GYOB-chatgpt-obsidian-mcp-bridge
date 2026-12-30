import fs from 'node:fs/promises'
import path from 'node:path'
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  getDefaultDataDir,
  isLoopbackHost,
  normalizePublicUrl,
  writeSecureFile,
} from '../src/config.js'
import { loadBridgeConfig } from '../src/settings.js'

const args = new Set(process.argv.slice(2))
const includeClients = args.has('--clients')
const offline = args.has('--offline')
const dataDir = getDefaultDataDir()
let savedConfig = {}
try {
  savedConfig = (await loadBridgeConfig(dataDir)).config
} catch {
  // Revocation must still work if the optional saved config is broken.
}
const port = Number(process.env.PORT || savedConfig.port || DEFAULT_PORT)
const tokenPath = path.join(dataDir, 'admin.token')
const statePath = path.join(dataDir, 'auth-state.json')

function warnTokenUrlMismatch(state) {
  const rawExpected = process.env.PUBLIC_URL || savedConfig.publicUrl
  if (!rawExpected) return
  let expected
  try {
    expected = normalizePublicUrl(rawExpected).toLowerCase()
  } catch {
    return
  }
  const others = new Set()
  const records = [...Object.values(state.accessTokens || {}), ...Object.values(state.refreshTokens || {})]
  for (const t of records) {
    if (!t || t.revoked || t.rotated || !t.resource) continue
    const norm = String(t.resource).toLowerCase().replace(/\/+$/, '').replace(/\/mcp$/, '')
    if (norm !== expected) {
      try {
        others.add(new URL(t.resource).origin)
      } catch {
        others.add(String(t.resource))
      }
    }
  }
  if (others.size > 0) {
    console.warn(
      `Warning: persisted OAuth tokens exist for a different public URL (${[...others].sort().join(', ')}). ` +
        'Quick-tunnel URLs rotate on restart and invalidate old tokens; run "npm run revoke -- --offline" (add -- --clients to clear clients) and reconnect, or use a stable PUBLIC_URL.',
    )
  }
}

async function revokeOffline() {
  let state
  try {
    state = JSON.parse(await fs.readFile(statePath, 'utf8'))
  } catch (err) {
    if (err.code === 'ENOENT') {
      console.log(`No auth state found at ${statePath}. Nothing to revoke.`)
      return
    }
    throw err
  }
  warnTokenUrlMismatch(state)
  const counts = {
    codes: Object.keys(state.codes || {}).length,
    accessTokens: Object.keys(state.accessTokens || {}).length,
    refreshTokens: Object.keys(state.refreshTokens || {}).length,
    clients: includeClients ? Object.keys(state.clients || {}).length : 0,
  }
  state.codes = {}
  state.accessTokens = {}
  state.refreshTokens = {}
  if (includeClients) state.clients = {}
  await writeSecureFile(statePath, JSON.stringify(state, null, 2), 0o600)
  console.log('Revoked OAuth state offline:', JSON.stringify(counts))
}

async function main() {
  if (offline) {
    await revokeOffline()
    return
  }

  let adminToken = process.env.ADMIN_TOKEN || ''
  if (!adminToken) {
    try {
      adminToken = (await fs.readFile(tokenPath, 'utf8')).trim()
    } catch (err) {
      if (err.code === 'ENOENT') {
        console.error(`Admin token not found at ${tokenPath}. Set ADMIN_TOKEN or pass --offline if the bridge is stopped.`)
        process.exitCode = 1
        return
      }
      throw err
    }
  }

  try {
    const state = JSON.parse(await fs.readFile(statePath, 'utf8'))
    warnTokenUrlMismatch(state)
  } catch {}

  const requestedHost = (process.env.HOST || savedConfig.host || DEFAULT_HOST).trim()
  const host = isLoopbackHost(requestedHost) ? requestedHost : DEFAULT_HOST
  const hostForUrl = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  const url = `http://${hostForUrl}:${port}/admin/revoke-all${includeClients ? '?clients=1' : ''}`
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) {
      console.error(`Revoke failed (HTTP ${res.status}):`, body.error || JSON.stringify(body))
      process.exitCode = 1
      return
    }
    console.log('All OAuth tokens revoked:', JSON.stringify(body.counts))
  } catch (err) {
    console.error(`Could not reach running bridge at ${url} (${err.message}).`)
    console.error('If the bridge is stopped, run: node scripts/revoke.js --offline')
    process.exitCode = 1
  }
}

main().catch((err) => {
  console.error(err.message)
  process.exitCode = 1
})
