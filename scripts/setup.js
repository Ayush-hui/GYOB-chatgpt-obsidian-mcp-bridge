import fs from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline/promises'
import {
  getDefaultDataDir,
  isLoopbackHost,
  normalizePublicUrl,
  resolveCloudflaredBinary,
} from '../src/config.js'
import {
  findObsidianVaults,
  getConfigPath,
  loadBridgeConfig,
  saveBridgeConfig,
} from '../src/settings.js'

const HELP = `Usage: npm run setup -- [options]

Save your bridge settings once. After that, "npm start" needs no environment variables.
Interactive mode runs when you do not pass --vault.

Options:
  --vault <path>          Obsidian vault folder (saved as an absolute path)
  --quick-tunnel          Use a free Cloudflare quick tunnel (default; URL changes on restart)
  --public-url <url>      Use your own stable HTTPS tunnel URL (for example a named Cloudflare Tunnel)
  --local                 Local-only mode: no tunnel (cannot be reached from ChatGPT Web)
  --port <num>            Local port from 1 to 65535 (default 8765)
  --host <addr>           Loopback host only: 127.0.0.1, localhost, or ::1 (default 127.0.0.1)
  -h, --help              Show this help

Examples:
  npm run setup
  npm run setup -- --vault "D:\\Notes\\My Vault"
  npm run setup -- --vault "D:\\Notes\\My Vault" --public-url "https://bridge.example.com"
  npm run setup -- --vault "D:\\Notes\\My Vault" --local

Settings file: %LOCALAPPDATA%\\obsidian-bridge\\config.json
(Override the data folder with BRIDGE_DATA_DIR.)
`

function parseArgs(argv) {
  const opts = {
    vault: null,
    publicUrl: null,
    local: false,
    quickTunnel: false,
    port: null,
    host: null,
    help: false,
  }
  const needValue = (flag, i) => {
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value after it.`)
    return value
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--vault') { opts.vault = needValue(a, i); i++ }
    else if (a === '--public-url') { opts.publicUrl = needValue(a, i); i++ }
    else if (a === '--local' || a === '--no-tunnel') opts.local = true
    else if (a === '--quick-tunnel') opts.quickTunnel = true
    else if (a === '--port') { opts.port = Number(needValue(a, i)); i++ }
    else if (a === '--host') { opts.host = needValue(a, i); i++ }
    else if (a === '--help' || a === '-h') opts.help = true
    else throw new Error(`Unknown option: ${a}. Run "npm run setup -- --help" to see all options.`)
  }
  const modes = [opts.publicUrl !== null, opts.local, opts.quickTunnel].filter(Boolean).length
  if (modes > 1) throw new Error('Choose only one of --quick-tunnel, --public-url, or --local.')
  return opts
}

function cleanPathInput(value) {
  return String(value ?? '').trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').trim()
}

async function validateVaultFolder(value) {
  const cleaned = cleanPathInput(value)
  if (!cleaned) throw new Error('Vault folder path is empty.')
  const full = path.resolve(cleaned)
  let stat
  try {
    stat = await fs.stat(full)
  } catch {
    throw new Error(`Vault folder not found: ${full}`)
  }
  if (!stat.isDirectory()) throw new Error(`Vault path is not a folder: ${full}`)
  return full
}

async function chooseVault({ vaultArg, savedVault, interactive, rl, log }) {
  if (vaultArg) return validateVaultFolder(vaultArg)

  if (savedVault) {
    try {
      const full = await validateVaultFolder(savedVault)
      if (!interactive) return full
      const answer = (await rl.question(`Use saved vault "${full}"? [Y/n]: `)).trim().toLowerCase()
      if (answer === '' || answer === 'y' || answer === 'yes') return full
    } catch {
      // Saved vault is gone; fall through to detection.
    }
  }

  const detected = await findObsidianVaults()

  if (detected.length === 0) {
    if (!interactive) {
      throw new Error('No vault set. Pass --vault "<folder path>" (or set OBSIDIAN_VAULT).')
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const answer = cleanPathInput(await rl.question('Paste the full path to your Obsidian vault folder: '))
      if (!answer) break
      try {
        return await validateVaultFolder(answer)
      } catch (err) {
        log(`  ${err.message}`)
      }
    }
    throw new Error('No valid vault folder given. Run setup again with --vault "<folder path>".')
  }

  if (!interactive) {
    if (detected.length === 1) {
      log(`Detected Obsidian vault: ${detected[0].path}`)
      return detected[0].path
    }
    throw new Error(
      `Found ${detected.length} Obsidian vaults. Pass --vault "<folder path>" to pick one:\n` +
        detected.map((v) => `  - ${v.path}`).join('\n'),
    )
  }

  log('\nObsidian vaults found on this PC:')
  detected.forEach((v, i) => log(`  ${i + 1}. ${v.path}${v.open ? '  (open in Obsidian)' : ''}`))
  while (true) {
    const answer = cleanPathInput(await rl.question(`\nPick a vault number [1-${detected.length}], or paste a folder path (Enter = 1): `))
    if (!answer) return detected[0].path
    if (/^\d+$/.test(answer)) {
      const choice = detected[Number(answer) - 1]
      if (choice) return choice.path
      log('Choose a number from the list.')
      continue
    }
    try {
      return await validateVaultFolder(answer)
    } catch (err) {
      log(err.message)
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log(HELP)
    return
  }

  const dataDir = getDefaultDataDir()
  const configPath = getConfigPath(dataDir)

  let existing = {}
  let replacingCorrupt = false
  try {
    existing = (await loadBridgeConfig(dataDir)).config
  } catch (err) {
    replacingCorrupt = true
    console.warn(`Warning: ${err.message}`)
    console.warn('The old settings file will be replaced with fresh settings.')
  }

  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY)
  const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : null
  try {
    const patch = {}
    const vaultArg = opts.vault || process.env.OBSIDIAN_VAULT || null
    if (!opts.vault && vaultArg) console.log('Using OBSIDIAN_VAULT from this terminal. Use --vault to choose another folder.')
    patch.vault = await chooseVault({
      vaultArg,
      savedVault: replacingCorrupt ? null : existing.vault || null,
      interactive,
      rl,
      log: (line) => console.log(line),
    })

    if (opts.publicUrl !== null) {
      let normalized
      try {
        normalized = normalizePublicUrl(opts.publicUrl)
      } catch (err) {
        throw new Error(`Invalid --public-url: ${err.message}`)
      }
      if (!normalized) throw new Error('Invalid --public-url: expected an https URL.')
      const parsedUrl = new URL(normalized)
      if (parsedUrl.username || parsedUrl.password) {
        throw new Error('Invalid --public-url: do not put a username or password in the URL.')
      }
      patch.publicUrl = normalized
      patch.noTunnel = false
    } else if (opts.local) {
      patch.publicUrl = null
      patch.noTunnel = true
    } else if (opts.quickTunnel) {
      patch.publicUrl = null
      patch.noTunnel = false
    }

    if (opts.port !== null) {
      if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
        throw new Error('--port must be a whole number from 1 to 65535.')
      }
      patch.port = opts.port
    }
    if (opts.host !== null) {
      if (!isLoopbackHost(opts.host)) {
        throw new Error('--host must be a loopback address: 127.0.0.1, localhost, or ::1.')
      }
      patch.host = opts.host.trim()
    }

    const { config } = await saveBridgeConfig(dataDir, patch, { replace: replacingCorrupt })

    const host = config.host || '127.0.0.1'
    const port = config.port ?? 8765
    const mode = config.noTunnel
      ? 'Local only (no tunnel)'
      : config.publicUrl
        ? `Stable public URL (${config.publicUrl})`
        : 'Cloudflare quick tunnel (URL changes when you restart)'

    console.log('\nSaved bridge settings')
    console.log('---------------------')
    console.log(`Config file:  ${configPath}`)
    console.log(`Vault:        ${config.vault}`)
    console.log(`Mode:         ${mode}`)
    console.log(`Local URL:    http://${host === '::1' ? '[::1]' : host}:${port}/`)
    if (config.publicUrl) console.log(`Public URL:   ${config.publicUrl}/mcp`)

    if (!config.noTunnel && !config.publicUrl) {
      const cf = resolveCloudflaredBinary()
      if (cf) console.log(`cloudflared:  ${cf}`)
      else console.warn('Warning: cloudflared was not found. Install it or set CLOUDFLARED_BIN before "npm start".')
    }

    console.log('\nNext steps:')
    console.log('  1. npm run doctor')
    console.log('  2. npm start')
    if (config.noTunnel) {
      console.log('  Local-only mode cannot be reached from ChatGPT Web.')
    } else if (!config.publicUrl) {
      console.log('  Copy the "Public MCP URL" from "npm start" into your ChatGPT connector.')
    }
  } finally {
    rl?.close()
  }
}

main().catch((err) => {
  console.error(`Error: ${err.message}`)
  process.exitCode = 1
})
