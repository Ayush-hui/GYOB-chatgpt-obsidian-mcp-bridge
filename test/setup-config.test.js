import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AuthServer } from '../src/auth.js'
import { start } from '../src/server.js'
import { findObsidianVaults, loadBridgeConfig, parseBool, resolveSettings } from '../src/settings.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OLD_URL = 'https://old-tunnel.trycloudflare.com'
const NEW_URL = 'https://new-tunnel.trycloudflare.com'

function cleanEnv(overrides = {}) {
  const env = { ...process.env }
  for (const key of [
    'OBSIDIAN_VAULT',
    'PUBLIC_URL',
    'ADMIN_TOKEN',
    'CLOUDFLARED_BIN',
    'BRIDGE_DATA_DIR',
    'PORT',
    'HOST',
    'NO_TUNNEL',
    'MCP_TOKEN',
    'OBSIDIAN_CONFIG',
    'APPDATA',
    'HOME',
    'USERPROFILE',
  ]) {
    delete env[key]
  }
  return { ...env, ...overrides }
}

function runNode(scriptRelative, args = [], env = {}, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(REPO_ROOT, scriptRelative), ...args], {
      cwd: REPO_ROOT,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      reject(new Error(`timed out running ${scriptRelative} ${args.join(' ')}\nstdout:\n${stdout}\nstderr:\n${stderr}`))
    }, timeoutMs)
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr })
    })
  })
}

async function withTempDirs(fn) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-setup-'))
  const vault = path.join(base, 'vault')
  const vault2 = path.join(base, 'vault two')
  const dataDir = path.join(base, 'data')
  const appData = path.join(base, 'appdata')
  await fs.mkdir(vault, { recursive: true })
  await fs.mkdir(vault2, { recursive: true })
  await fs.mkdir(dataDir, { recursive: true })
  await fs.mkdir(appData, { recursive: true })
  try {
    return await fn({ base, vault, vault2, dataDir, appData })
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

function waitForOutput(child, getOutput, pattern, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const check = () => {
      if (pattern.test(getOutput())) {
        clearInterval(timer)
        resolve()
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer)
        reject(new Error(`timed out waiting for ${pattern}\noutput:\n${getOutput()}`))
      }
    }
    const timer = setInterval(check, 50)
    child.once('exit', (code) => {
      clearInterval(timer)
      if (pattern.test(getOutput())) resolve()
      else reject(new Error(`child exited with code ${code} before matching ${pattern}\noutput:\n${getOutput()}`))
    })
  })
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise((resolve) => child.once('exit', resolve))
  try { child.kill() } catch {}
  const timeout = new Promise((resolve) => setTimeout(resolve, 3000).unref())
  const done = await Promise.race([exited.then(() => true), timeout.then(() => false)])
  if (!done) {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    await new Promise((resolve) => killer.once('close', resolve))
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2000).unref())])
  }
}

function spawnCli(args, env) {
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'src', 'cli.js'), ...args], {
    cwd: REPO_ROOT,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (d) => { output += d })
  child.stderr.on('data', (d) => { output += d })
  return { child, getOutput: () => output }
}

async function seedAuthState(dataDir, { publicUrl = OLD_URL } = {}) {
  const auth = new AuthServer({ dataDir, publicUrl })
  await auth.init()
  const now = Date.now()
  auth.state.clients['client-0'] = {
    client_id: 'client-0',
    client_name: 'Client 0',
    redirect_uris: ['http://127.0.0.1:9/cb'],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    client_id_issued_at: now,
  }
  auth.state.accessTokens['a'.repeat(64)] = {
    clientId: 'client-0',
    scope: 'vault',
    resource: `${publicUrl}/mcp`,
    expiresAt: now + 60 * 60 * 1000,
    createdAt: now,
    revoked: false,
  }
  auth.state.refreshTokens['b'.repeat(64)] = {
    clientId: 'client-0',
    scope: 'vault',
    resource: `${publicUrl}/mcp`,
    expiresAt: now + 60 * 60 * 1000,
    createdAt: now,
    revoked: false,
    rotated: false,
    familyId: 'f'.repeat(32),
  }
  auth.state.codes['c'.repeat(64)] = {
    clientId: 'client-0',
    redirectUri: 'http://127.0.0.1:9/cb',
    scope: 'vault',
    resource: `${publicUrl}/mcp`,
    codeChallenge: 'x'.repeat(43),
    expiresAt: now + 60 * 1000,
    used: false,
  }
  await auth.save()
}

// ---------------------------------------------------------------------------
// resolveSettings precedence + parseBool
// ---------------------------------------------------------------------------
test('Settings precedence and tunnel flags', () => {
  // resolveSettings uses CLI flag > env > saved config > default, preserves port 0, and local beats saved public URL
  {
    const saved = {
      vault: 'C:\\saved-vault',
      port: 9000,
      host: 'localhost',
      publicUrl: 'https://saved.example.com',
      noTunnel: false,
    }

    const fromSaved = resolveSettings({ args: {}, env: {}, saved })
    assert.equal(fromSaved.vault, 'C:\\saved-vault')
    assert.equal(fromSaved.port, 9000)
    assert.equal(fromSaved.host, 'localhost')
    assert.equal(fromSaved.publicUrl, 'https://saved.example.com')
    assert.equal(fromSaved.noTunnel, false)

    const fromEnv = resolveSettings({
      args: { vault: null, port: null, host: null, publicUrl: null, local: false },
      env: {
        OBSIDIAN_VAULT: 'C:\\env-vault',
        PORT: '9100',
        HOST: '::1',
        PUBLIC_URL: 'https://env.example.com',
        NO_TUNNEL: '0',
      },
      saved,
    })
    assert.equal(fromEnv.vault, 'C:\\env-vault')
    assert.equal(fromEnv.port, 9100)
    assert.equal(fromEnv.host, '::1')
    assert.equal(fromEnv.publicUrl, 'https://env.example.com')
    assert.equal(fromEnv.noTunnel, false)

    const fromCli = resolveSettings({
      args: {
        vault: 'C:\\cli-vault',
        port: 0,
        host: '127.0.0.1',
        publicUrl: 'https://cli.example.com',
        local: true,
      },
      env: {
        OBSIDIAN_VAULT: 'C:\\env-vault',
        PORT: '9100',
        HOST: '::1',
        PUBLIC_URL: 'https://env.example.com',
        NO_TUNNEL: '0',
      },
      saved,
    })
    assert.equal(fromCli.vault, 'C:\\cli-vault')
    assert.equal(fromCli.port, 0)
    assert.equal(fromCli.host, '127.0.0.1')
    assert.equal(fromCli.publicUrl, null, '--local must clear a configured public URL')
    assert.equal(fromCli.noTunnel, true)

    const emptyEnv = resolveSettings({ args: {}, env: { OBSIDIAN_VAULT: '', PORT: '', PUBLIC_URL: '' }, saved })
    assert.equal(emptyEnv.vault, 'C:\\saved-vault')
    assert.equal(emptyEnv.port, 9000)
    assert.equal(emptyEnv.publicUrl, 'https://saved.example.com')

    const defaults = resolveSettings({ args: {}, env: {}, saved: {} })
    assert.equal(defaults.vault, null)
    assert.equal(defaults.port, 8765)
    assert.equal(defaults.host, '127.0.0.1')
    assert.equal(defaults.publicUrl, null)
    assert.equal(defaults.noTunnel, false)
  }

  // resolveSettings parses NO_TUNNEL loosely and lets an explicit PUBLIC_URL override saved local mode
  {
    for (const value of ['1', 'true', 'TRUE', 'yes', 'on']) {
      assert.equal(parseBool(value), true, value)
      const s = resolveSettings({ args: {}, env: { NO_TUNNEL: value }, saved: { publicUrl: NEW_URL } })
      assert.equal(s.noTunnel, true)
      assert.equal(s.publicUrl, null)
    }
    for (const value of ['0', 'false', 'FALSE', 'no', 'off', 'maybe']) {
      assert.equal(parseBool(value), false, value)
      const s = resolveSettings({ args: {}, env: { NO_TUNNEL: value }, saved: { publicUrl: NEW_URL } })
      assert.equal(s.noTunnel, false)
      assert.equal(s.publicUrl, NEW_URL)
    }
    const envUrlWins = resolveSettings({
      args: {},
      env: { PUBLIC_URL: NEW_URL },
      saved: { noTunnel: true },
    })
    assert.equal(envUrlWins.noTunnel, false)
    assert.equal(envUrlWins.publicUrl, NEW_URL)
    assert.equal(resolveSettings({ args: {}, env: {}, saved: { noTunnel: true, publicUrl: NEW_URL } }).publicUrl, null)
  }
})

// ---------------------------------------------------------------------------
// setup.js + doctor + CLI saved config
// ---------------------------------------------------------------------------
test('Saved vault, port and CLI overrides across setup, doctor and startup', async () => {
  // setup saves vault and mode, doctor passes from saved config, and CLI starts with no vault env var
  await withTempDirs(async ({ vault, dataDir, appData }) => {
    const env = cleanEnv({ BRIDGE_DATA_DIR: dataDir, APPDATA: appData })
    const setup = await runNode('scripts/setup.js', ['--vault', vault, '--local'], env)
    assert.equal(setup.code, 0, `stdout:\n${setup.stdout}\nstderr:\n${setup.stderr}`)
    assert.match(setup.stdout, /Saved bridge settings/)
    assert.match(setup.stdout, /Local only/)

    const config = JSON.parse(await fs.readFile(path.join(dataDir, 'config.json'), 'utf8'))
    assert.equal(config.vault, path.resolve(vault))
    assert.equal(config.noTunnel, true)
    assert.equal(config.publicUrl, undefined)

    const doctor = await runNode(
      'scripts/doctor.js',
      [],
      cleanEnv({ BRIDGE_DATA_DIR: dataDir, APPDATA: appData, CLOUDFLARED_BIN: path.join(appData, 'missing-cloudflared.exe') }),
    )
    assert.equal(doctor.code, 0, `stdout:\n${doctor.stdout}\nstderr:\n${doctor.stderr}`)
    assert.match(doctor.stdout, /Saved config: loaded/)
    assert.match(doctor.stdout, /Vault:\s+.*\(OK\)/)
    assert.match(doctor.stdout, /Tunnel:\s+skipped \(--local local-only mode\)/)
    assert.match(doctor.stdout, /All doctor checks passed/)

    const { child, getOutput } = spawnCli(['--port', '0'], env)
    try {
      await waitForOutput(child, getOutput, /Public MCP URL:\s+http:\/\/127\.0\.0\.1:\d+\/mcp/)
      assert.match(getOutput(), /Vault:\s+.*vault/)
      assert.match(getOutput(), /Mode:\s+local/)
      assert.match(getOutput(), /Saved Config:\s+.*config\.json/)
    } finally {
      await stopChild(child)
    }
  })

  // saved port is used by CLI and doctor; CLI/env still override saved vault; --local overrides saved public URL
  await withTempDirs(async ({ vault, vault2, dataDir, appData }) => {
    const port = await getFreePort()
    const env = cleanEnv({ BRIDGE_DATA_DIR: dataDir, APPDATA: appData })
    const setup = await runNode('scripts/setup.js', ['--vault', vault, '--local', '--port', String(port)], env)
    assert.equal(setup.code, 0, `stdout:\n${setup.stdout}\nstderr:\n${setup.stderr}`)

    const saved = JSON.parse(await fs.readFile(path.join(dataDir, 'config.json'), 'utf8'))
    assert.equal(saved.port, port)

    // No --port flag: saved port must be used.
    const first = spawnCli([], env)
    try {
      const url = new RegExp(`Public MCP URL:\\s+http://127\\.0\\.0\\.1:${port}/mcp`)
      await waitForOutput(first.child, first.getOutput, url)
      assert.match(first.getOutput(), new RegExp(`Local Dashboard:\\s+http://127\\.0\\.0\\.1:${port}/`))
      assert.match(first.getOutput(), /Mode:\s+local/)
    } finally {
      await stopChild(first.child)
    }

    // Env vault overrides saved vault; CLI flags still beat env.
    const second = spawnCli(['--port', '0'], { ...env, OBSIDIAN_VAULT: vault2 })
    try {
      await waitForOutput(second.child, second.getOutput, /Public MCP URL:\s+http:\/\/127\.0\.0\.1:\d+\/mcp/)
      assert.ok(second.getOutput().includes(vault2), `expected env vault in output:\n${second.getOutput()}`)
    } finally {
      await stopChild(second.child)
    }

    // Saved stable public URL, then CLI --local must still force local mode.
    const setupPublic = await runNode(
      'scripts/setup.js',
      ['--vault', vault, '--public-url', 'https://stable.example.com'],
      env,
    )
    assert.equal(setupPublic.code, 0, `stdout:\n${setupPublic.stdout}\nstderr:\n${setupPublic.stderr}`)
    const publicCfg = JSON.parse(await fs.readFile(path.join(dataDir, 'config.json'), 'utf8'))
    assert.equal(publicCfg.publicUrl, 'https://stable.example.com')
    assert.equal(publicCfg.noTunnel, false)
    assert.equal(publicCfg.port, port, 'unspecified fields stay saved')

    const doctorPublic = await runNode(
      'scripts/doctor.js',
      [],
      cleanEnv({ BRIDGE_DATA_DIR: dataDir, APPDATA: appData, CLOUDFLARED_BIN: path.join(appData, 'missing-cloudflared.exe') }),
    )
    assert.equal(doctorPublic.code, 0, `stdout:\n${doctorPublic.stdout}\nstderr:\n${doctorPublic.stderr}`)
    assert.match(doctorPublic.stdout, /PUBLIC_URL set \(https:\/\/stable\.example\.com\)/)

    const forcedLocal = spawnCli(['--local', '--port', '0'], env)
    try {
      await waitForOutput(forcedLocal.child, forcedLocal.getOutput, /Public MCP URL:\s+http:\/\/127\.0\.0\.1:\d+\/mcp/)
      assert.match(forcedLocal.getOutput(), /Mode:\s+local/)
      assert.doesNotMatch(forcedLocal.getOutput(), /Mode:\s+external-tunnel/)
    } finally {
      await stopChild(forcedLocal.child)
    }
  })
})

test('Vault discovery, invalid input and corrupt settings recovery', async () => {
  // setup rejects bad input without writing config, and corrupt config is reported by CLI/doctor then repaired by setup
  await withTempDirs(async ({ base, vault, dataDir, appData }) => {
    const env = cleanEnv({ BRIDGE_DATA_DIR: dataDir, APPDATA: appData })
    const configPath = path.join(dataDir, 'config.json')

    const badRuns = [
      [['--vault', path.join(base, 'missing'), '--local'], /Vault folder not found/],
      [['--vault', vault, '--local', '--port', '0'], /--port must be a whole number from 1 to 65535/],
      [['--vault', vault, '--local', '--host', '0.0.0.0'], /loopback address/],
      [['--vault', vault, '--public-url', 'http://example.com'], /Invalid --public-url/],
      [['--vault', vault, '--public-url', 'https://user:pass@example.com'], /username or password/],
      [['--vault', vault, '--local', '--quick-tunnel'], /Choose only one/],
      [['--vault', vault, '--public-url'], /--public-url needs a value/],
      [['--vault', vault, '--bogus'], /Unknown option/],
    ]
    for (const [args, pattern] of badRuns) {
      const res = await runNode('scripts/setup.js', args, env)
      assert.equal(res.code, 1, `${args.join(' ')}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
      assert.match(res.stderr, pattern)
    }
    await assert.rejects(fs.stat(configPath), { code: 'ENOENT' })

    await fs.writeFile(configPath, '{ not valid json', 'utf8')
    const cli = await runNode('src/cli.js', ['--vault', vault, '--local', '--port', '0'], env)
    assert.equal(cli.code, 1)
    assert.match(cli.stderr, /Saved bridge config is invalid/)
    assert.match(cli.stderr, /npm run setup/)

    const doctor = await runNode('scripts/doctor.js', [], env)
    assert.equal(doctor.code, 1)
    assert.match(doctor.stdout, /Saved config: INVALID/)
    assert.match(doctor.stderr, /Saved bridge config is invalid/)

    // Bad field type is rejected on load as well.
    await fs.writeFile(configPath, JSON.stringify({ vault, port: 70000 }), 'utf8')
    const invalidPort = await runNode('scripts/doctor.js', [], env)
    assert.equal(invalidPort.code, 1)
    assert.match(invalidPort.stderr, /port must be a whole number/)

    // setup replaces the corrupt file
    const repair = await runNode('scripts/setup.js', ['--vault', vault, '--local'], env)
    assert.equal(repair.code, 0, `stdout:\n${repair.stdout}\nstderr:\n${repair.stderr}`)
    assert.match(repair.stderr, /will be replaced/)
    const repaired = JSON.parse(await fs.readFile(configPath, 'utf8'))
    assert.equal(repaired.vault, path.resolve(vault))
    assert.equal(repaired.noTunnel, true)

    // CLI rejects invalid flag values cleanly.
    const badPort = spawnCli(['--port', 'abc'], env)
    try {
      const result = await new Promise((resolve) => badPort.child.once('close', (code) => resolve(code)))
      assert.equal(result, 1)
      assert.match(badPort.getOutput(), /PORT must be a whole number/)
    } finally {
      await stopChild(badPort.child)
    }

    // BOM-prefixed JSON is accepted.
    await fs.writeFile(configPath, '\uFEFF' + JSON.stringify({ vault: path.resolve(vault), noTunnel: true }), 'utf8')
    const loaded = await loadBridgeConfig(dataDir)
    assert.equal(loaded.config.vault, path.resolve(vault))
    assert.equal(loaded.config.noTunnel, true)
  })

  // setup detects Obsidian vaults, auto-picks a single candidate, and asks for --vault when several exist
  await withTempDirs(async ({ base, vault, vault2, dataDir, appData }) => {
    const missing = path.join(base, 'deleted-vault')
    const obsidianDir = path.join(appData, 'obsidian')
    await fs.mkdir(obsidianDir, { recursive: true })
    const obsidianJson = path.join(obsidianDir, 'obsidian.json')
    await fs.writeFile(
      obsidianJson,
      JSON.stringify({
        vaults: {
          a: { path: vault, ts: 1, open: false },
          b: { path: vault2, ts: 2, open: true },
          c: { path: missing, ts: 3, open: false },
        },
      }),
      'utf8',
    )

    const env = cleanEnv({ BRIDGE_DATA_DIR: dataDir, APPDATA: appData, OBSIDIAN_CONFIG: obsidianJson })

    const found = await findObsidianVaults(env)
    assert.deepEqual(
      found.map((v) => v.path),
      [path.resolve(vault2), path.resolve(vault)],
      'open vault sorts first; missing vaults are hidden',
    )

    const ambiguous = await runNode('scripts/setup.js', ['--local'], env)
    assert.equal(ambiguous.code, 1)
    assert.match(ambiguous.stderr, /Found 2 Obsidian vaults/)
    assert.ok(ambiguous.stderr.includes(path.resolve(vault)))
    assert.ok(ambiguous.stderr.includes(path.resolve(vault2)))

    // One valid detected vault => auto-selected in non-interactive mode.
    await fs.writeFile(obsidianJson, JSON.stringify({ vaults: { only: { path: vault, ts: 1, open: true } } }), 'utf8')
    const auto = await runNode('scripts/setup.js', ['--local'], env)
    assert.equal(auto.code, 0, `stdout:\n${auto.stdout}\nstderr:\n${auto.stderr}`)
    assert.match(auto.stdout, /Detected Obsidian vault/)
    const config = JSON.parse(await fs.readFile(path.join(dataDir, 'config.json'), 'utf8'))
    assert.equal(config.vault, path.resolve(vault))

    // Corrupt obsidian.json is ignored without crashing.
    await fs.writeFile(obsidianJson, 'not json', 'utf8')
    assert.deepEqual(await findObsidianVaults(env), [])
  })
})

// ---------------------------------------------------------------------------
// Obsidian vault detection
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// revoke.js with saved config
// ---------------------------------------------------------------------------
test('revoke uses saved public URL for mismatch warnings and saved port for online revocation', async () => {
  await withTempDirs(async ({ vault, dataDir, appData }) => {
    const env = cleanEnv({ BRIDGE_DATA_DIR: dataDir, APPDATA: appData })
    const setup = await runNode('scripts/setup.js', ['--vault', vault, '--public-url', NEW_URL], env)
    assert.equal(setup.code, 0, `stdout:\n${setup.stdout}\nstderr:\n${setup.stderr}`)

    await seedAuthState(dataDir, { publicUrl: OLD_URL })
    const offline = await runNode('scripts/revoke.js', ['--offline'], env)
    assert.equal(offline.code, 0, `stdout:\n${offline.stdout}\nstderr:\n${offline.stderr}`)
    assert.match(offline.stderr, /different public URL/)
    assert.ok(offline.stderr.includes(OLD_URL), offline.stderr)

    // Re-seed state, start a real bridge on a free port, then save that port in config.
    await seedAuthState(dataDir, { publicUrl: NEW_URL })
    const server = await start({ root: vault, port: 0, host: '127.0.0.1', publicUrl: NEW_URL, dataDir })
    try {
      const port = server.address().port
      const updated = await runNode('scripts/setup.js', ['--vault', vault, '--port', String(port)], env)
      assert.equal(updated.code, 0, `stdout:\n${updated.stdout}\nstderr:\n${updated.stderr}`)

      const online = await runNode('scripts/revoke.js', [], env)
      assert.equal(online.code, 0, `stdout:\n${online.stdout}\nstderr:\n${online.stderr}`)
      assert.match(online.stdout, /All OAuth tokens revoked/)
      assert.match(online.stdout, /"accessTokens":1/)

      const state = JSON.parse(await fs.readFile(path.join(dataDir, 'auth-state.json'), 'utf8'))
      assert.deepEqual(state.accessTokens, {})
      assert.deepEqual(state.refreshTokens, {})
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })
})
