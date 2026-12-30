import fs from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import {
  getDefaultDataDir,
  isLoopbackHost,
  normalizePublicUrl,
  resolveCloudflaredBinary,
} from '../src/config.js'
import { getConfigPath, loadBridgeConfig, resolveSettings } from '../src/settings.js'

function parseArgs(argv) {
  const opts = { vault: null, publicUrl: null, local: false, port: null, host: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--vault' && argv[i + 1]) opts.vault = argv[++i]
    else if (a === '--public-url' && argv[i + 1]) opts.publicUrl = argv[++i]
    else if (a === '--local' || a === '--allow-local') opts.local = true
    else if (a === '--port' && argv[i + 1]) opts.port = Number(argv[++i])
    else if (a === '--host' && argv[i + 1]) opts.host = argv[++i]
    else if (a === '--help' || a === '-h') {
      console.log(`Usage: node scripts/doctor.js [options]

Saved settings are loaded from %LOCALAPPDATA%\\obsidian-bridge\\config.json (see "npm run setup").

Options:
  --vault <path>        Obsidian vault path (or OBSIDIAN_VAULT env, or saved setting)
  --public-url <url>    Existing HTTPS tunnel URL (or PUBLIC_URL env, or saved setting; https required except loopback http)
  --local               Local-only setup: cloudflared is not required (or saved local mode)
  --port <num>          Local port to probe (default 8765, or PORT env, or saved setting)
  --host <addr>         Loopback host only (default 127.0.0.1, or HOST env, or saved setting)

Exits nonzero when Node < 22, HOST is not a loopback address, PUBLIC_URL is invalid
(plain http is allowed only for loopback hosts), OBSIDIAN_VAULT is unset/missing/not
a directory, cloudflared is unavailable without PUBLIC_URL (or --local), or the saved
config file is invalid. Precedence: CLI flag > environment variable > saved config > default.`)
      process.exit(0)
    }
  }
  return opts
}

function checkPort(p) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host: '127.0.0.1', port: p })
    s.once('connect', () => { s.destroy(); resolve('in-use (bridge may be running)') })
    s.once('error', () => resolve('free'))
    s.setTimeout(500, () => { s.destroy(); resolve('free') })
  })
}

async function countDir(dir, filter) {
  try {
    const entries = await fs.readdir(dir)
    return filter ? entries.filter(filter).length : entries.length
  } catch {
    return 0
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const dataDir = getDefaultDataDir()
  let saved = {}
  let configFile = ''
  let configExists = false
  let configError = null
  try {
    const loaded = await loadBridgeConfig(dataDir)
    saved = loaded.config
    configFile = loaded.path
    configExists = loaded.exists
  } catch (err) {
    configError = err
    configFile = getConfigPath(dataDir)
  }
  const settings = resolveSettings({ args, env: process.env, saved })
  const port = settings.port
  const host = settings.host
  const vaultPath = settings.vault || ''
  const publicUrl = settings.publicUrl || ''
  const failures = []
  if (configError) failures.push(configError.message)

  const nodeMajor = Number(process.versions.node.split('.')[0])
  console.log('Obsidian Bridge Doctor')
  console.log('----------------------')
  const nodeOk = nodeMajor >= 22
  if (!nodeOk) failures.push(`Node.js v${process.versions.node} is too old; Node.js >= 22 is required`)
  console.log(`Node.js:      v${process.versions.node} ${nodeOk ? '(OK)' : '(NEED >=22!)'}`)
  console.log(`Platform:     ${process.platform} (${process.arch})`)
  if (configError) {
    console.log(`Saved config: INVALID (${configFile || 'config.json'}) - run "npm run setup" to fix`)
  } else {
    console.log(`Saved config: ${configExists ? `loaded (${configFile})` : `none (${configFile || 'config.json'}); using flags/env only`}`)
  }
  console.log(`Port ${port}:    ${await checkPort(Number(port))}`)
  const hostOk = isLoopbackHost(host)
  if (!hostOk) {
    failures.push(`HOST must be a loopback address (127.0.0.1, localhost, or ::1); public binding is prohibited: ${host}`)
  }
  console.log(`Bind host:    ${host} ${hostOk ? '(OK)' : '(MUST BE LOOPBACK!)'}`)

  if (!vaultPath) {
    failures.push('OBSIDIAN_VAULT is not set (pass --vault <path>, set the OBSIDIAN_VAULT environment variable, or run "npm run setup")')
    console.log('Vault:        NOT SET (pass --vault <path>, set OBSIDIAN_VAULT, or run "npm run setup")')
  } else {
    try {
      const st = await fs.stat(vaultPath)
      if (st.isDirectory()) {
        console.log(`Vault:        ${vaultPath} (OK)`)
      } else {
        failures.push(`OBSIDIAN_VAULT is not a directory: ${vaultPath}`)
        console.log(`Vault:        ${vaultPath} (NOT A DIRECTORY!)`)
      }
    } catch {
      failures.push(`OBSIDIAN_VAULT does not exist: ${vaultPath}`)
      console.log(`Vault:        ${vaultPath} (MISSING!)`)
    }
  }

  const cf = resolveCloudflaredBinary()
  let publicUrlOk = false
  let normalizedPublicUrl = ''
  if (publicUrl) {
    try {
      normalizedPublicUrl = normalizePublicUrl(publicUrl) || ''
      publicUrlOk = Boolean(normalizedPublicUrl)
    } catch {}
    if (!publicUrlOk) {
      failures.push(
        `PUBLIC_URL is not a valid http(s) URL for a secure public endpoint (https required; http allowed only for loopback hosts): ${publicUrl}`,
      )
    }
  }
  if (publicUrlOk) {
    console.log(`Tunnel:       PUBLIC_URL set (${normalizedPublicUrl}) (OK)`)
  } else if (settings.noTunnel) {
    console.log('Tunnel:       skipped (--local local-only mode)')
  } else if (cf) {
    console.log(`Tunnel:       cloudflared ${cf} (OK)`)
  } else {
    failures.push('cloudflared not found and PUBLIC_URL is not set (install cloudflared, set PUBLIC_URL, or pass --local for local-only mode)')
  }
  console.log(`cloudflared:  ${cf ? cf + ' (OK)' : 'NOT FOUND'}`)
  console.log(`Data dir:     ${dataDir}`)

  const statePath = path.join(dataDir, 'auth-state.json')
  try {
    const st = JSON.parse(await fs.readFile(statePath, 'utf8'))
    console.log(`OAuth state:  ${Object.keys(st.clients || {}).length} client(s), ${Object.keys(st.accessTokens || {}).length} access, ${Object.keys(st.refreshTokens || {}).length} refresh`)
  } catch {
    console.log('OAuth state:  not initialized yet')
  }

  console.log(`Inbox items:  ${await countDir(path.join(dataDir, 'inbox'), (n) => n.endsWith('.json'))}`)
  console.log(`Trash merges: ${await countDir(path.join(dataDir, 'trash'))}`)

  if (failures.length > 0) {
    console.error(`\nDoctor found ${failures.length} problem(s):`)
    for (const f of failures) console.error(`  - ${f}`)
    process.exitCode = 1
  } else {
    console.log('\nAll doctor checks passed.')
  }
}

main().catch((err) => {
  console.error(err.message)
  process.exitCode = 1
})
