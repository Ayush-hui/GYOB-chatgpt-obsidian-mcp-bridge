import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AuthServer } from '../src/auth.js'
import { start } from '../src/server.js'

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
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-scripts-'))
  const vault = path.join(base, 'vault')
  const dataDir = path.join(base, 'data')
  await fs.mkdir(vault, { recursive: true })
  await fs.mkdir(dataDir, { recursive: true })
  try {
    return await fn({ base, vault, dataDir })
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
}

async function seedAuthState(dataDir, { clients = 1 } = {}) {
  const auth = new AuthServer({ dataDir, publicUrl: OLD_URL })
  await auth.init()
  const now = Date.now()
  for (let i = 0; i < clients; i++) {
    auth.state.clients[`client-${i}`] = {
      client_id: `client-${i}`,
      client_name: `Client ${i}`,
      redirect_uris: ['http://127.0.0.1:9/cb'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      client_id_issued_at: now,
    }
  }
  auth.state.accessTokens['a'.repeat(64)] = {
    clientId: 'client-0',
    scope: 'vault',
    resource: `${OLD_URL}/mcp`,
    expiresAt: now + 60 * 60 * 1000,
    createdAt: now,
    revoked: false,
  }
  auth.state.refreshTokens['b'.repeat(64)] = {
    clientId: 'client-0',
    scope: 'vault',
    resource: `${OLD_URL}/mcp`,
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
    resource: `${OLD_URL}/mcp`,
    codeChallenge: 'x'.repeat(43),
    expiresAt: now + 60 * 1000,
    used: false,
  }
  await auth.save()
  return auth
}

async function waitForOutput(child, getOutput, pattern, timeoutMs = 20_000) {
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

// ---------------------------------------------------------------------------
// doctor
// ---------------------------------------------------------------------------
test('Doctor validates vault, tunnel, host and URL settings', async () => {
  // doctor exits nonzero when vault is unset, missing, or not a directory
  await withTempDirs(async ({ base, vault, dataDir }) => {
    const notDir = path.join(base, 'file.txt')
    await fs.writeFile(notDir, 'x')

    const unset = await runNode('scripts/doctor.js', [], cleanEnv({ BRIDGE_DATA_DIR: dataDir }))
    assert.equal(unset.code, 1)
    assert.match(unset.stderr, /OBSIDIAN_VAULT is not set/)
    assert.match(unset.stdout, /NOT SET/)

    const missing = await runNode(
      'scripts/doctor.js',
      ['--vault', path.join(base, 'does-not-exist')],
      cleanEnv({ BRIDGE_DATA_DIR: dataDir, CLOUDFLARED_BIN: path.join(base, 'no-cloudflared.exe'), PUBLIC_URL: NEW_URL }),
    )
    assert.equal(missing.code, 1)
    assert.match(missing.stderr, /OBSIDIAN_VAULT does not exist/)

    const file = await runNode(
      'scripts/doctor.js',
      [],
      cleanEnv({ BRIDGE_DATA_DIR: dataDir, OBSIDIAN_VAULT: notDir, CLOUDFLARED_BIN: path.join(base, 'no-cloudflared.exe'), PUBLIC_URL: NEW_URL }),
    )
    assert.equal(file.code, 1)
    assert.match(file.stderr, /not a directory/)

    // doctor exits nonzero when cloudflared is unavailable and no PUBLIC_URL/--local is given
    const res = await runNode(
      'scripts/doctor.js',
      ['--vault', vault, '--port', '1'],
      cleanEnv({ BRIDGE_DATA_DIR: dataDir, CLOUDFLARED_BIN: path.join(base, 'missing-cloudflared.exe') }),
    )
    assert.equal(res.code, 1)
    assert.match(res.stderr, /cloudflared not found and PUBLIC_URL is not set/)
    assert.match(res.stdout, /cloudflared:\s+NOT FOUND/)
    assert.doesNotMatch(res.stdout, /All doctor checks passed/)

    // doctor exits 0 for a valid vault with PUBLIC_URL or --local (with missing cloudflared)
    const missingCf = path.join(base, 'missing-cloudflared.exe')
    const local = await runNode(
      'scripts/doctor.js',
      ['--vault', vault, '--local', '--port', '1'],
      cleanEnv({ BRIDGE_DATA_DIR: dataDir, CLOUDFLARED_BIN: missingCf }),
    )
    assert.equal(local.code, 0, `stdout:\n${local.stdout}\nstderr:\n${local.stderr}`)
    assert.match(local.stdout, /Tunnel:\s+skipped \(--local local-only mode\)/)
    assert.match(local.stdout, /All doctor checks passed/)

    const publicUrl = await runNode(
      'scripts/doctor.js',
      ['--vault', vault, '--port', '1'],
      cleanEnv({ BRIDGE_DATA_DIR: dataDir, CLOUDFLARED_BIN: missingCf, PUBLIC_URL: NEW_URL }),
    )
    assert.equal(publicUrl.code, 0, `stdout:\n${publicUrl.stdout}\nstderr:\n${publicUrl.stderr}`)
    assert.match(publicUrl.stdout, /PUBLIC_URL set/)
    assert.match(publicUrl.stdout, /All doctor checks passed/)

    // Invalid PUBLIC_URL is a doctor failure
    const invalidUrl = await runNode(
      'scripts/doctor.js',
      ['--vault', vault, '--port', '1'],
      cleanEnv({ BRIDGE_DATA_DIR: dataDir, CLOUDFLARED_BIN: missingCf, PUBLIC_URL: 'not-a-url' }),
    )
    assert.equal(invalidUrl.code, 1)
    assert.match(invalidUrl.stderr, /PUBLIC_URL is not a valid http\(s\) URL/)

    // doctor rejects non-loopback HOST and plain-http non-loopback PUBLIC_URL, accepts loopback http
    const baseEnv = { BRIDGE_DATA_DIR: dataDir, CLOUDFLARED_BIN: missingCf }

    // HOST env non-loopback -> failure
    const envHost = await runNode(
      'scripts/doctor.js',
      ['--vault', vault, '--local', '--port', '1'],
      cleanEnv({ ...baseEnv, HOST: '0.0.0.0' }),
    )
    assert.equal(envHost.code, 1, `stdout:\n${envHost.stdout}\nstderr:\n${envHost.stderr}`)
    assert.match(envHost.stderr, /HOST must be a loopback address/)
    assert.match(envHost.stdout, /Bind host:\s+0\.0\.0\.0 \(MUST BE LOOPBACK!\)/)

    // --host non-loopback overrides a good env HOST -> failure
    const argHost = await runNode(
      'scripts/doctor.js',
      ['--vault', vault, '--local', '--port', '1', '--host', '192.168.1.50'],
      cleanEnv({ ...baseEnv, HOST: '127.0.0.1' }),
    )
    assert.equal(argHost.code, 1, `stdout:\n${argHost.stdout}\nstderr:\n${argHost.stderr}`)
    assert.match(argHost.stderr, /HOST must be a loopback address/)
    assert.match(argHost.stdout, /Bind host:\s+192\.168\.1\.50 \(MUST BE LOOPBACK!\)/)

    // Plain http PUBLIC_URL for a non-loopback host -> failure
    for (const badUrl of ['http://example.com', 'http://public.trycloudflare.com', 'http://10.0.0.5:8765']) {
      const res = await runNode(
        'scripts/doctor.js',
        ['--vault', vault, '--port', '1'],
        cleanEnv({ ...baseEnv, PUBLIC_URL: badUrl }),
      )
      assert.equal(res.code, 1, `${badUrl}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
      assert.match(res.stderr, /PUBLIC_URL is not a valid http\(s\) URL/)
      assert.doesNotMatch(res.stdout, /All doctor checks passed/)
    }

    // Loopback http PUBLIC_URL + loopback HOST (env and --host, IPv4/localhost/IPv6) -> pass
    for (const hostArgs of [[], ['--host', 'localhost'], ['--host', '::1']]) {
      const res = await runNode(
        'scripts/doctor.js',
        ['--vault', vault, '--port', '1', ...hostArgs],
        cleanEnv({ ...baseEnv, PUBLIC_URL: 'http://127.0.0.1:8765' }),
      )
      assert.equal(res.code, 0, `${hostArgs.join(' ')}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
      assert.match(res.stdout, /Tunnel:\s+PUBLIC_URL set \(http:\/\/127\.0\.0\.1:8765\) \(OK\)/)
      assert.match(res.stdout, /All doctor checks passed/)
    }
  })
})

test('doctor reports OAuth state/inbox/trash counts without mutating state', async () => {
  await withTempDirs(async ({ vault, dataDir }) => {
    await seedAuthState(dataDir)
    const res = await runNode(
      'scripts/doctor.js',
      ['--vault', vault, '--local', '--port', '1'],
      cleanEnv({ BRIDGE_DATA_DIR: dataDir }),
    )
    assert.equal(res.code, 0)
    assert.match(res.stdout, /OAuth state:\s+1 client\(s\), 1 access, 1 refresh/)
    assert.match(res.stdout, /Inbox items:\s+0/)
    assert.match(res.stdout, /Trash merges:\s+0/)
  })
})

// ---------------------------------------------------------------------------
// revoke.js --offline
// ---------------------------------------------------------------------------
test('Offline revocation with and without saved sessions', async () => {
  // revoke.js --offline clears tokens and codes, warns about a different PUBLIC_URL, and keeps clients unless --clients
  await withTempDirs(async ({ dataDir }) => {
    await seedAuthState(dataDir)
    const res = await runNode(
      'scripts/revoke.js',
      ['--offline'],
      cleanEnv({ BRIDGE_DATA_DIR: dataDir, PUBLIC_URL: NEW_URL }),
    )
    assert.equal(res.code, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
    assert.match(res.stderr, /different public URL/)
    assert.ok(res.stderr.includes(OLD_URL), `warning should mention old URL: ${res.stderr}`)
    assert.match(res.stdout, /Revoked OAuth state offline/)
    assert.match(res.stdout, /"accessTokens":1/)
    assert.match(res.stdout, /"refreshTokens":1/)
    assert.match(res.stdout, /"codes":1/)
    assert.match(res.stdout, /"clients":0/)

    let state = JSON.parse(await fs.readFile(path.join(dataDir, 'auth-state.json'), 'utf8'))
    assert.deepEqual(state.accessTokens, {})
    assert.deepEqual(state.refreshTokens, {})
    assert.deepEqual(state.codes, {})
    assert.equal(Object.keys(state.clients).length, 1, 'clients kept without --clients')

    // Re-seed and clear clients too
    await seedAuthState(dataDir)
    const resClients = await runNode(
      'scripts/revoke.js',
      ['--offline', '--clients'],
      cleanEnv({ BRIDGE_DATA_DIR: dataDir }),
    )
    assert.equal(resClients.code, 0, `stdout:\n${resClients.stdout}\nstderr:\n${resClients.stderr}`)
    assert.match(resClients.stdout, /"clients":1/)
    state = JSON.parse(await fs.readFile(path.join(dataDir, 'auth-state.json'), 'utf8'))
    assert.deepEqual(state.clients, {})
    assert.deepEqual(state.accessTokens, {})
    assert.doesNotMatch(resClients.stderr, /different public URL/, 'no warning when PUBLIC_URL is unset')
  })

  // revoke.js --offline succeeds when no auth state exists yet
  await withTempDirs(async ({ dataDir }) => {
    const res = await runNode('scripts/revoke.js', ['--offline'], cleanEnv({ BRIDGE_DATA_DIR: dataDir }))
    assert.equal(res.code, 0)
    assert.match(res.stdout, /No auth state found/)
    assert.match(res.stdout, /Nothing to revoke/)
  })
})

// ---------------------------------------------------------------------------
// revoke.js online
// ---------------------------------------------------------------------------
test('Online revocation requires a running bridge and admin token', async () => {
  // revoke.js online posts to a running bridge using admin.token and clears tokens
  await withTempDirs(async ({ vault, dataDir }) => {
    await seedAuthState(dataDir)
    const adminToken = (await fs.readFile(path.join(dataDir, 'admin.token'), 'utf8')).trim()
    assert.ok(adminToken.length >= 32)

    const server = await start({
      root: vault,
      port: 0,
      host: '127.0.0.1',
      publicUrl: OLD_URL,
      dataDir,
    })
    try {
      const port = server.address().port
      const res = await runNode(
        'scripts/revoke.js',
        [],
        cleanEnv({ BRIDGE_DATA_DIR: dataDir, PORT: String(port) }),
      )
      assert.equal(res.code, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
      assert.match(res.stdout, /All OAuth tokens revoked/)
      assert.match(res.stdout, /"accessTokens":1/)
      assert.match(res.stdout, /"refreshTokens":1/)

      const state = JSON.parse(await fs.readFile(path.join(dataDir, 'auth-state.json'), 'utf8'))
      assert.deepEqual(state.accessTokens, {})
      assert.deepEqual(state.refreshTokens, {})
      assert.deepEqual(state.codes, {})
      assert.equal(Object.keys(state.clients).length, 1)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  // revoke.js online exits nonzero when admin token is missing or the bridge is unreachable
  await withTempDirs(async ({ dataDir }) => {
    const noToken = await runNode('scripts/revoke.js', [], cleanEnv({ BRIDGE_DATA_DIR: dataDir, PORT: '1' }))
    assert.equal(noToken.code, 1)
    assert.match(noToken.stderr, /Admin token not found/)

    // Create admin.token via AuthServer init, but nothing is listening on port 1
    const auth = new AuthServer({ dataDir, publicUrl: OLD_URL })
    await auth.init()
    const unreachable = await runNode('scripts/revoke.js', [], cleanEnv({ BRIDGE_DATA_DIR: dataDir, PORT: '1' }))
    assert.equal(unreachable.code, 1)
    assert.match(unreachable.stderr, /Could not reach running bridge/)
    assert.match(unreachable.stderr, /node scripts\/revoke\.js --offline/)
  })
})

// ---------------------------------------------------------------------------
// CLI: old public URL rotation warning
// ---------------------------------------------------------------------------
test('CLI warns when persisted OAuth tokens belong to a different public URL', async () => {
  await withTempDirs(async ({ vault, dataDir }) => {
    await seedAuthState(dataDir)
    let output = ''
    const child = spawn(
      process.execPath,
      [path.join(REPO_ROOT, 'src', 'cli.js'), '--local', '--vault', vault, '--port', '0'],
      {
        cwd: REPO_ROOT,
        env: cleanEnv({ BRIDGE_DATA_DIR: dataDir }),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d) => { output += d })
    child.stderr.on('data', (d) => { output += d })
    try {
      // Wait for the banner/final lines, which are printed after the rotation warning,
      // to avoid racing the assertions below.
      await waitForOutput(child, () => output, /Public MCP URL:\s+http:\/\/127\.0\.0\.1:\d+\/mcp/)
      assert.ok(output.includes(OLD_URL), `warning should mention old URL:\n${output}`)
      assert.match(output, /npm run revoke -- --offline/)
      assert.match(output, /Secure Obsidian MCP Bridge is running/)
      assert.match(output, /Mode:\s+local/)
      assert.match(output, /Public MCP URL:\s+http:\/\/127\.0\.0\.1:\d+\/mcp/)
      assert.doesNotMatch(output, /<port>/)
    } finally {
      await stopChild(child)
    }
  })
})

// ---------------------------------------------------------------------------
async function createFakeCloudflared(base, scriptJs) {
  if (process.platform === 'win32') {
    const bin = path.join(base, 'cloudflared.cmd')
    await fs.writeFile(bin, `@echo off\r\n"${process.execPath}" -e "${scriptJs.replaceAll('"', '\\"')}"\r\n`, 'utf8')
    return bin
  }
  const bin = path.join(base, 'cloudflared')
  await fs.writeFile(bin, `#!/bin/sh\nexec "${process.execPath}" -e '${scriptJs.replaceAll("'", "'\\''")}'\n`, 'utf8')
  await fs.chmod(bin, 0o755)
  return bin
}

test('Tunnel failure stops the CLI during and after startup', async () => {
  // CLI exits nonzero cleanly when cloudflared exits unexpectedly after tunnel startup
  await withTempDirs(async ({ base, vault, dataDir }) => {
    const fakeBin = await createFakeCloudflared(
      base,
      "console.log('https://fake-tunnel-exit.trycloudflare.com'); setTimeout(() => process.exit(2), 500);",
    )
    let stdout = ''
    let stderr = ''
    const child = spawn(
      process.execPath,
      [path.join(REPO_ROOT, 'src', 'cli.js'), '--vault', vault, '--port', '0'],
      {
        cwd: REPO_ROOT,
        env: cleanEnv({ BRIDGE_DATA_DIR: dataDir, CLOUDFLARED_BIN: fakeBin }),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    try {
      const exited = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`CLI hung after cloudflared exited\nstdout:\n${stdout}\nstderr:\n${stderr}`))
        }, 10_000)
        child.once('close', (code, signal) => {
          clearTimeout(timer)
          resolve({ code, signal })
        })
      })
      assert.equal(exited.code, 1, `expected exit code 1, got ${exited.code}\nstdout:\n${stdout}\nstderr:\n${stderr}`)
      assert.match(stdout, /Secure Obsidian MCP Bridge is running/)
      assert.match(stdout, /Mode:\s+cloudflared-quick-tunnel/)
      assert.match(stdout, /Public MCP URL:\s+https:\/\/fake-tunnel-exit\.trycloudflare\.com\/mcp/)
      assert.match(stderr, /cloudflared exited unexpectedly/i)
      assert.match(stderr, /dead/i)
    } finally {
      await stopChild(child)
    }
  })

  // CLI --require-tunnel exits nonzero without hanging when cloudflared fails to start
  await withTempDirs(async ({ base, vault, dataDir }) => {
    const badBin = path.join(base, process.platform === 'win32' ? 'bad-cloudflared.exe' : 'bad-cloudflared')
    await fs.writeFile(badBin, 'not an executable', 'utf8')
    const res = await runNode(
      'src/cli.js',
      ['--vault', vault, '--port', '0', '--require-tunnel'],
      cleanEnv({ BRIDGE_DATA_DIR: dataDir, CLOUDFLARED_BIN: badBin }),
      { timeoutMs: 10_000 },
    )
    assert.equal(res.code, 1, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
    assert.match(res.stderr, /Tunnel failed:/)
    assert.doesNotMatch(res.stdout, /Secure Obsidian MCP Bridge is running/)
  })
})
