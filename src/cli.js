import { spawn } from 'node:child_process'
import {
  extractQuickTunnelUrl,
  getDefaultDataDir,
  isLoopbackHost,
  resolveCloudflaredBinary,
} from './config.js'
import { getConfigPath, loadBridgeConfig, resolveSettings } from './settings.js'
import { start } from './server.js'

function parseArgs(argv) {
  const opts = { local: false, requireTunnel: false, vault: null, port: null, host: null, publicUrl: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--local' || a === '--no-tunnel') opts.local = true
    else if (a === '--require-tunnel') opts.requireTunnel = true
    else if (a === '--vault' && argv[i + 1]) opts.vault = argv[++i]
    else if (a === '--port' && argv[i + 1]) opts.port = Number(argv[++i])
    else if (a === '--host' && argv[i + 1]) opts.host = argv[++i]
    else if (a === '--public-url' && argv[i + 1]) opts.publicUrl = argv[++i]
    else if (a === '--help' || a === '-h') {
      console.log(`Usage: node src/cli.js [options]

Saved settings (vault, mode, port, host, public URL) are loaded from
%LOCALAPPDATA%\\obsidian-bridge\\config.json. Run "npm run setup" once to save them.

Options:
  --vault <path>         Obsidian vault path (or OBSIDIAN_VAULT env, or saved setting)
  --port <num>           Local port (default 8765, or PORT env, or saved setting)
  --host <addr>          Loopback host only (default 127.0.0.1, or HOST env, or saved setting)
  --public-url <url>     Existing HTTPS tunnel URL (or PUBLIC_URL env, or saved setting)
  --local                Run local-only without cloudflared (or NO_TUNNEL=1)
  --require-tunnel       Fail if cloudflared is unavailable instead of falling back

Precedence: CLI flag > environment variable > saved config > default.
`)
      process.exit(0)
    }
  }
  return opts
}

function waitForTunnelUrl(child, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    let settled = false
    let buffer = ''

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        reject(new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for cloudflared quick tunnel URL`))
      }
    }, timeoutMs)

    const onChunk = (chunk) => {
      if (settled) return
      const text = chunk.toString('utf8')
      buffer += text
      const match = extractQuickTunnelUrl(buffer)
      if (match) {
        settled = true
        clearTimeout(timer)
        resolve(match)
      }
    }

    child.stdout?.on('data', onChunk)
    child.stderr?.on('data', onChunk)
    child.once('error', (err) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(err)
      }
    })
    child.once('exit', (code) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(new Error(`cloudflared exited unexpectedly with code ${code}`))
      }
    })
  })
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const dataDir = getDefaultDataDir()
  let saved = {}
  let configPath = getConfigPath(dataDir)
  try {
    const loaded = await loadBridgeConfig(dataDir)
    saved = loaded.config
    configPath = loaded.path
  } catch (err) {
    console.error(`Error: ${err.message}`)
    process.exitCode = 1
    return
  }
  const settings = resolveSettings({ args, env: process.env, saved })
  const vault = settings.vault
  const port = settings.port
  const host = settings.host
  const explicitPublicUrl = settings.publicUrl
  const noTunnel = settings.noTunnel

  if (!vault) {
    console.error('Error: Set OBSIDIAN_VAULT environment variable or pass --vault <path>, or run "npm run setup" once to save it.')
    process.exitCode = 1
    return
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('Error: PORT must be a whole number from 0 to 65535.')
    process.exitCode = 1
    return
  }
  if (!isLoopbackHost(host)) {
    console.error('Error: Public binding prohibited. Leave HOST=127.0.0.1 and use the tunnel for HTTPS.')
    process.exitCode = 1
    return
  }

  let tunnelChild = null
  let tunnelActive = false
  let stopping = false
  const server = await start({
    root: vault,
    port,
    host,
    publicUrl: explicitPublicUrl,
    dataDir,
    logger: (entry) => {
      const parts = [new Date().toISOString(), entry.route]
      if (entry.rpc) parts.push(entry.rpc)
      if (entry.tool) parts.push(entry.tool)
      if (entry.grant) parts.push(`grant=${entry.grant}`)
      if (entry.status !== undefined) parts.push(`status=${entry.status}`)
      if (entry.ok !== undefined) parts.push(`ok=${entry.ok}`)
      if (entry.reason) parts.push(`reason=${entry.reason}`)
      if (entry.ms !== undefined) parts.push(`${entry.ms}ms`)
      console.log(parts.join(' '))
    },
  })

  const cleanup = () => {
    stopping = true
    if (tunnelChild && !tunnelChild.killed) {
      try {
        tunnelChild.kill('SIGTERM')
      } catch {}
    }
    server.close()
  }

  process.on('SIGINT', () => {
    console.log('\nStopping Obsidian Bridge...')
    cleanup()
    process.exit(0)
  })
  process.on('SIGTERM', () => {
    cleanup()
    process.exit(0)
  })
  process.on('exit', () => {
    if (tunnelChild && !tunnelChild.killed) {
      try {
        tunnelChild.kill()
      } catch {}
    }
  })

  const localUrl = server.bridge.getLocalUrl()
  let mode = 'local'

  if (explicitPublicUrl) {
    mode = 'external-tunnel'
  } else if (!noTunnel) {
    const bin = resolveCloudflaredBinary()
    if (!bin) {
      if (args.requireTunnel) {
        cleanup()
        console.error('Error: cloudflared binary not found. Install cloudflared, set CLOUDFLARED_BIN, or pass --local.')
        process.exitCode = 1
        return
      }
      console.warn('Warning: cloudflared not found (checked CLOUDFLARED_BIN, PATH, and %USERPROFILE%\\.t3\\tools\\cloudflared).')
      console.warn('Falling back to local-only mode. Install cloudflared or set PUBLIC_URL to connect ChatGPT Web.')
    } else {
      const tunnelArgs = ['tunnel', '--url', localUrl, '--no-autoupdate']
      const isWinBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)
      console.log(`Starting cloudflared quick tunnel (${bin}) -> ${localUrl} ...`)
      try {
        tunnelChild = isWinBatch
          ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', bin, ...tunnelArgs], {
              stdio: ['ignore', 'pipe', 'pipe'],
              windowsHide: true,
            })
          : spawn(bin, tunnelArgs, {
              stdio: ['ignore', 'pipe', 'pipe'],
              shell: false,
            })

        const onTunnelPostStartExit = (code, signal) => {
          if (stopping || !tunnelActive) return
          tunnelActive = false
          const detail = signal ? `signal ${signal}` : `code ${code}`
          console.error(`Error: cloudflared exited unexpectedly (${detail}); public tunnel URL is dead. Stopping bridge.`)
          cleanup()
          process.exitCode = 1
        }
        tunnelChild.once('exit', onTunnelPostStartExit)

        const tunnelUrl = await waitForTunnelUrl(tunnelChild)
        server.bridge.auth.setPublicUrl(tunnelUrl)
        mode = 'cloudflared-quick-tunnel'
        tunnelActive = true
        if (tunnelChild.exitCode !== null || tunnelChild.signalCode !== null) {
          onTunnelPostStartExit(tunnelChild.exitCode, tunnelChild.signalCode)
          return
        }
      } catch (err) {
        if (tunnelChild) {
          try { tunnelChild.kill() } catch {}
          tunnelChild = null
        }
        if (args.requireTunnel) {
          cleanup()
          console.error(`Tunnel failed: ${err.message}`)
          process.exitCode = 1
          return
        }
        console.warn(`Warning: cloudflared tunnel failed (${err.message}). Running local-only.`)
      }
    }
  }

  const publicUrl = server.bridge.auth.publicUrl
  const otherPublicUrls = server.bridge.auth.getPersistedOtherPublicUrls()
  if (otherPublicUrls.length > 0) {
    console.warn(
      `Warning: persisted OAuth tokens exist for a different public URL (${otherPublicUrls.join(', ')}). ` +
        'Quick-tunnel URLs rotate on restart and invalidate old tokens; run "npm run revoke -- --offline --clients" and reconnect in ChatGPT, or use a stable PUBLIC_URL.',
    )
  }
  console.log('\n============================================================')
  console.log(' Secure Obsidian MCP Bridge is running')
  console.log('============================================================')
  console.log(` Mode:              ${mode}`)
  console.log(` Vault:             ${server.bridge.vault.root}`)
  console.log(` Saved Config:      ${configPath}`)
  console.log(` Data Dir:          ${dataDir}`)
  console.log(` Public MCP URL:    ${publicUrl}/mcp`)
  console.log(` OAuth Issuer:      ${publicUrl}`)
  console.log(` Local Dashboard:   ${localUrl}/`)
  console.log(` Screenshot Upload: ${localUrl}/upload`)
  console.log(` Dashboard:         ${localUrl}/`)
  console.log('------------------------------------------------------------')
  if (mode === 'local') {
    console.log(' NOTE: Local-only mode is NOT reachable from ChatGPT Web.')
  } else {
    console.log(' Connect in ChatGPT Web: Plugins -> Add custom MCP server')
    console.log(`   Server URL:     ${publicUrl}/mcp`)
    console.log('   Authentication: OAuth')
    console.log(' If ChatGPT still fails, the connector URL is stale: delete the old connector and add this URL.')
  }
  console.log(' Stop:   Press Ctrl+C')
  console.log(' Setup:  npm run setup (save vault + mode once; then "npm start" needs no env vars)')
  console.log(' Revoke: npm run revoke (while running) or npm run revoke -- --offline (when stopped)')
  console.log('============================================================\n')
}

main().catch((err) => {
  console.error(err.message)
  process.exit(1)
})
