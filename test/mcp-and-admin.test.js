import http from 'node:http'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { start } from '../src/server.js'
import { randomToken, sha256Base64Url } from '../src/config.js'

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII='

const withServer = async (fn, opts = {}) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-srv-vault-'))
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-srv-data-'))
  const token = 't'.repeat(40)
  const logs = []
  const server = await start({
    root,
    token,
    port: 0,
    dataDir,
    logger: (e) => logs.push(e),
    ...opts,
  })
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  try {
    await fn({ server, baseUrl, root, dataDir, token, logs })
  } finally {
    await new Promise((r) => server.close(r))
    await fs.rm(root, { recursive: true, force: true })
    await fs.rm(dataDir, { recursive: true, force: true })
  }
}

async function rpc(baseUrl, authHeader, method, params = undefined, id = 1) {
  const headers = { 'content-type': 'application/json' }
  if (authHeader) headers.authorization = authHeader
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  return { res, json: await res.json().catch(() => null) }
}

async function getUploadCsrf(baseUrl) {
  const res = await fetch(`${baseUrl}/upload`)
  assert.equal(res.status, 200)
  const html = await res.text()
  const m = /const csrfToken = "([^"]+)"/.exec(html)
  assert.ok(m, 'upload page must embed a per-page CSRF token')
  return m[1]
}

async function getInboxCsrf(baseUrl) {
  const res = await fetch(`${baseUrl}/inbox`)
  assert.equal(res.status, 200)
  const html = await res.text()
  const m = /name="csrf" value="([^"]+)"/.exec(html)
  assert.ok(m, 'inbox page must embed a per-page CSRF token')
  return m[1]
}

async function uploadJson(baseUrl, payload, { csrf = null, headers = {} } = {}) {
  const h = { 'content-type': 'application/json', ...headers }
  if (csrf) h['x-csrf-token'] = csrf
  return fetch(`${baseUrl}/upload`, {
    method: 'POST',
    headers: h,
    body: JSON.stringify(payload),
  })
}

function buildMultipart(fields, file) {
  const boundary = '----TestBoundary123'
  const chunks = []
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`))
  }
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`,
    ),
  )
  chunks.push(file.bytes)
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`))
  return { boundary, body: Buffer.concat(chunks) }
}

async function startOAuth(baseUrl, { redirectUri, state = 's', extra = {} }) {
  const reg = await (
    await fetch(`${baseUrl}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Test Client', redirect_uris: [redirectUri] }),
    })
  ).json()
  assert.ok(reg.client_id, 'registration must succeed')
  const verifier = randomToken(32)
  const g = await fetch(
    `${baseUrl}/authorize?` +
      new URLSearchParams({
        response_type: 'code',
        client_id: reg.client_id,
        redirect_uri: redirectUri,
        code_challenge: sha256Base64Url(verifier),
        code_challenge_method: 'S256',
        state,
        ...extra,
      }),
    { redirect: 'manual' },
  )
  return { reg, verifier, g }
}

function oauthFormFromHtml(html) {
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1]
  const request = /name="request" value="([^"]+)"/.exec(html)?.[1]
  assert.ok(csrf && request, 'consent page must include request and csrf hidden inputs')
  return { csrf, request }
}

test('MCP discovery, authentication and argument validation', async () => {
  // MCP protocol: 401 headers (missing vs invalid), metadata URL, initialize, 19 tools, dynamic local URLs, errors
  await withServer(async ({ baseUrl, token }) => {
    // Missing auth -> 401 with WWW-Authenticate + _meta['mcp/www_authenticate'] WITHOUT error/error_description
    const unauth = await rpc(baseUrl, null, 'tools/list')
    assert.equal(unauth.res.status, 401)
    const wwwMissing = unauth.res.headers.get('www-authenticate') || ''
    assert.match(wwwMissing, /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource\/mcp"/)
    assert.ok(!wwwMissing.includes('error='), 'missing-token challenge must omit error')
    assert.ok(!wwwMissing.includes('error_description'), 'missing-token challenge must omit error_description')
    assert.ok(Array.isArray(unauth.json.result?._meta?.['mcp/www_authenticate']))
    const mcpMissing = unauth.json.result._meta['mcp/www_authenticate'][0]
    assert.match(mcpMissing, /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource\/mcp"/)
    assert.ok(!mcpMissing.includes('error='))

    // A3: the advertised resource_metadata URL resolves and its resource === <baseUrl>/mcp
    const metaUrl = /resource_metadata="([^"]+)"/.exec(wwwMissing)[1]
    const metaRes = await fetch(metaUrl)
    assert.equal(metaRes.status, 200)
    const metaJson = await metaRes.json()
    assert.equal(metaJson.resource, `${baseUrl}/mcp`)
    assert.deepEqual(metaJson.authorization_servers, [baseUrl])

    // Invalid token -> 401 INCLUDING error/error_description in both header and mcp/www_authenticate
    const invalid = await rpc(baseUrl, 'Bearer definitely-not-a-token', 'tools/list')
    assert.equal(invalid.res.status, 401)
    const wwwInvalid = invalid.res.headers.get('www-authenticate') || ''
    assert.match(wwwInvalid, /error="invalid_token"/)
    assert.match(wwwInvalid, /error_description="invalid_token"/)
    const mcpInvalid = invalid.json.result._meta['mcp/www_authenticate'][0]
    assert.match(mcpInvalid, /error="invalid_token"/)

    // GET /mcp -> 405
    const getRes = await fetch(`${baseUrl}/mcp`, { method: 'GET' })
    assert.equal(getRes.status, 405)

    // Initialize negotiates 2025-06-18 and 2025-03-26 and uses the ACTUAL local port/URL (C1)
    const init = await rpc(baseUrl, `Bearer ${token}`, 'initialize', { protocolVersion: '2025-06-18' })
    assert.equal(init.json.result.protocolVersion, '2025-06-18')
    const instructions = init.json.result.instructions
    assert.match(instructions, /image_inbox/)
    assert.match(instructions, /GYOB it/, 'instructions must define the GYOB it shortcut trigger')
    assert.ok(instructions.includes(`${baseUrl}/upload`), 'instructions must include actual upload URL')
    assert.ok(!instructions.includes('<port>'), 'instructions must not contain <port> literal')
    assert.ok(!instructions.includes('127.0.0.1:8765'), 'instructions must not hardcode default port 8765')

    const init2 = await rpc(baseUrl, `Bearer ${token}`, 'initialize', { protocolVersion: '2025-03-26' })
    assert.equal(init2.json.result.protocolVersion, '2025-03-26')

    // notifications/initialized -> 202
    const notif = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    })
    assert.equal(notif.status, 202)

    // ping
    const ping = await rpc(baseUrl, `Bearer ${token}`, 'ping')
    assert.deepEqual(ping.json.result, {})

    // All tools have annotations and _meta.securitySchemes
    const list = await rpc(baseUrl, `Bearer ${token}`, 'tools/list')
    assert.equal(list.json.result.tools.length, 21)
    assert.equal(list.json.result.tools.find(t => t.name === 'study_context').annotations.readOnlyHint, true)
    assert.equal(list.json.result.tools.find(t => t.name === 'save_study').annotations.readOnlyHint, false)
    for (const tool of list.json.result.tools) {
      assert.equal(typeof tool.annotations.readOnlyHint, 'boolean')
      assert.equal(typeof tool.annotations.destructiveHint, 'boolean')
      assert.equal(typeof tool.annotations.idempotentHint, 'boolean')
      assert.equal(typeof tool.annotations.openWorldHint, 'boolean')
      assert.deepEqual(tool._meta.securitySchemes, [{ type: 'oauth2', scopes: ['vault'] }])
    }
    const imageInboxTool = list.json.result.tools.find((t) => t.name === 'image_inbox')
    assert.ok(imageInboxTool.description.includes(`${baseUrl}/upload`))
    assert.ok(!imageInboxTool.description.includes('<port>'))
    assert.ok(!imageInboxTool.description.includes('8765'))

    assert.ok(list.json.result.tools.find(t => t.name === 'delete').annotations.destructiveHint)

    // Unknown method
    const unk = await rpc(baseUrl, `Bearer ${token}`, 'no/such')
    assert.equal(unk.json.error.code, -32601)

    // Invalid JSON -> 400
    const badJson = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: '{not-json',
    })
    assert.equal(badJson.status, 400)
  })

  // tools/call accepts null arguments for zero-arg tools, rejects non-object arguments with -32602, and treats append separator null as default
  await withServer(async ({ baseUrl, token, root }) => {
    await fs.writeFile(path.join(root, 'Note.md'), 'Hello', 'utf8')

    // Zero-arg tool with arguments: null succeeds
    const listNull = await rpc(baseUrl, `Bearer ${token}`, 'tools/call', { name: 'list', arguments: null })
    assert.equal(listNull.res.status, 200)
    assert.equal(listNull.json.result.isError, false)
    const listed = JSON.parse(listNull.json.result.content[0].text)
    assert.ok(Array.isArray(listed))
    assert.equal(listed.length, 1)
    assert.equal(listed[0].path, 'Note.md')

    // Non-object arguments must still return JSON-RPC -32602
    for (const badArgs of ['bad', ['a'], 123, true, false]) {
      const bad = await rpc(baseUrl, `Bearer ${token}`, 'tools/call', { name: 'list', arguments: badArgs })
      assert.equal(bad.res.status, 200)
      assert.equal(bad.json.error.code, -32602)
    }

    // Non-object params must also return -32602 cleanly
    const badParams = await rpc(baseUrl, `Bearer ${token}`, 'tools/call', null)
    assert.equal(badParams.res.status, 200)
    assert.equal(badParams.json.error.code, -32602)

    // append with separator: null uses default "\n\n" separator
    const readRes = await rpc(baseUrl, `Bearer ${token}`, 'tools/call', { name: 'read', arguments: { path: 'Note.md' } })
    const initial = JSON.parse(readRes.json.result.content[0].text)
    const appendArgs = { path: 'Note.md', content: 'World', expected_version: initial.version, separator: null }
    const req2 = await rpc(baseUrl, `Bearer ${token}`, 'tools/call', { name: 'append', arguments: appendArgs })
    assert.equal(req2.res.status, 200)
    assert.equal(req2.json.result.isError, false)
    const appended = JSON.parse(req2.json.result.content[0].text)
    assert.equal(appended.verified, true)
    assert.equal(appended.markdown, 'Hello\n\nWorld')
  })
})

test('screenshot inbox: CSRF on JSON/multipart upload + delete, exact origin, image preview thumbnail, image via inbox_id removes inbox only on success', () =>
  withServer(async ({ baseUrl, token, dataDir, root }) => {
    // Upload page renders with nonce CSP and per-page CSRF token
    const page = await fetch(`${baseUrl}/upload`)
    assert.equal(page.status, 200)
    assert.match(page.headers.get('content-security-policy') || '', /script-src 'nonce-/)
    await page.text()
    const csrf = await getUploadCsrf(baseUrl)

    // Missing / invalid CSRF rejected for JSON uploads
    const noCsrf = await uploadJson(baseUrl, { name: 'proof.png', base64: TINY_PNG_B64 })
    assert.equal(noCsrf.status, 403)
    const wrongCsrf = await uploadJson(baseUrl, { name: 'proof.png', base64: TINY_PNG_B64 }, { csrf: 'wrong-token' })
    assert.equal(wrongCsrf.status, 403)

    // Invalid image signature rejected (with valid CSRF -> reaches validation as 400)
    const badUp = await uploadJson(baseUrl, { name: 'fake.png', base64: Buffer.from('not a png at all').toString('base64') }, { csrf })
    assert.equal(badUp.status, 400)

    // A5: wrong loopback Origin / cross-site fetch rejected even with valid CSRF
    const wrongOrigin = await uploadJson(baseUrl, { name: 'origin.png', base64: TINY_PNG_B64 }, { csrf, headers: { origin: 'http://127.0.0.1:1' } })
    assert.equal(wrongOrigin.status, 403)
    const crossSite = await uploadJson(baseUrl, { name: 'origin.png', base64: TINY_PNG_B64 }, { csrf, headers: { 'sec-fetch-site': 'cross-site' } })
    assert.equal(crossSite.status, 403)

    // Valid JSON upload with exact Origin + same-origin fetch site
    const up = await uploadJson(baseUrl, { name: 'proof.png', base64: TINY_PNG_B64 }, { csrf, headers: { origin: baseUrl, 'sec-fetch-site': 'same-origin' } })
    assert.equal(up.status, 201)
    const item = await up.json()
    assert.ok(item.id)

    // Valid JSON upload with header token only
    const up2 = await uploadJson(baseUrl, { name: 'header.png', base64: TINY_PNG_B64 }, { csrf })
    assert.equal(up2.status, 201)
    const item2 = await up2.json()

    // Valid multipart upload requires CSRF (form field or header)
    const pngBuf = Buffer.from(TINY_PNG_B64, 'base64')
    const noCsrfMp = buildMultipart({}, { filename: 'mp.png', contentType: 'image/png', bytes: pngBuf })
    const mpMissing = await fetch(`${baseUrl}/upload`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${noCsrfMp.boundary}` },
      body: noCsrfMp.body,
    })
    assert.equal(mpMissing.status, 403)

    const mpParts = buildMultipart({ csrf }, { filename: 'mp.png', contentType: 'image/png', bytes: pngBuf })
    const mpUp = await fetch(`${baseUrl}/upload`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${mpParts.boundary}` },
      body: mpParts.body,
    })
    assert.equal(mpUp.status, 201)
    const item3 = await mpUp.json()

    // image_inbox tool lists all three
    const inboxRes = await rpc(baseUrl, `Bearer ${token}`, 'tools/call', { name: 'image_inbox', arguments: {} })
    const inboxData = JSON.parse(inboxRes.json.result.content[0].text)
    assert.equal(inboxData.items.length, 3)
    assert.ok(inboxData.upload_url.endsWith('/upload'))
    assert.ok(!inboxData.upload_url.includes('<port>'))

    const createArgs = { path: 'Q.md', content: 'Question' }
    const created = JSON.parse((await rpc(baseUrl, `Bearer ${token}`, 'tools/call', { name: 'create', arguments: createArgs })).json.result.content[0].text)

    const imgArgs = { name: 'Images/proof.png', note: 'Q.md', expected_version: created.version, inbox_id: item.id }
    const thumbRes = await fetch(`${baseUrl}/inbox/${item.id}/file`)
    assert.equal(thumbRes.status, 200)
    assert.equal(thumbRes.headers.get('content-type'), 'image/png')
    assert.deepEqual(Buffer.from(await thumbRes.arrayBuffer()), pngBuf)

    const imgDone = JSON.parse((await rpc(baseUrl, `Bearer ${token}`, 'tools/call', { name: 'image', arguments: imgArgs })).json.result.content[0].text)
    assert.equal(imgDone.verified, true)
    assert.equal(imgDone.inbox_removed, item.id)

    // Confirm inbox item was removed after success
    await assert.rejects(fs.stat(path.join(dataDir, 'inbox', `${item.id}.json`)), { code: 'ENOENT' })

    const upDef = await uploadJson(baseUrl, { name: 'shot.png', base64: TINY_PNG_B64 }, { csrf })
    assert.equal(upDef.status, 201)
    const itemDef = await upDef.json()
    const createTargetArgs = { path: 'Concepts/Limits.md', content: '# Limits\n' }
    const target = JSON.parse((await rpc(baseUrl, `Bearer ${token}`, 'tools/call', { name: 'create', arguments: createTargetArgs })).json.result.content[0].text)
    const defImgArgs = { note: 'Concepts/Limits.md', expected_version: target.version, inbox_id: itemDef.id }
    const defImgDone = JSON.parse((await rpc(baseUrl, `Bearer ${token}`, 'tools/call', { name: 'image', arguments: defImgArgs })).json.result.content[0].text)
    assert.equal(defImgDone.verified, true)
    assert.equal(defImgDone.storage, 'inline')
    assert.match(defImgDone.markdown, /gyob-image:/)
    assert.ok(!JSON.stringify(defImgDone).includes(TINY_PNG_B64))
    assert.equal(defImgDone.inbox_removed, itemDef.id)
    assert.deepEqual(await fs.readdir(path.join(root, 'Concepts')), ['Limits.md'])
    assert.ok((await fs.readFile(path.join(root, 'Concepts', 'Limits.md'), 'utf8')).includes('![image](data:image/png;base64,' + TINY_PNG_B64 + ')'))
    assert.equal(await fs.stat(path.join(root, 'Assets')).then(() => true).catch(() => false), false)

    // Failure on stale expected_version preserves the remaining inbox item!
    const remainingId = item2.id
    const failArgs = { name: 'Assets/fail2.png', note: 'Q.md', expected_version: 'stale', inbox_id: remainingId }
    const failDone = await rpc(baseUrl, `Bearer ${token}`, 'tools/call', { name: 'image', arguments: failArgs })
    assert.equal(failDone.json.result.isError, true)
    assert.equal((await fs.stat(path.join(dataDir, 'inbox', `${remainingId}.json`))).isFile(), true)

    // Inbox delete requires CSRF; valid token removes metadata + image
    const delNoCsrf = await fetch(`${baseUrl}/inbox/${item3.id}/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(delNoCsrf.status, 403)
    const inboxCsrf = await getInboxCsrf(baseUrl)
    const delCrossSite = await fetch(`${baseUrl}/inbox/${item3.id}/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': inboxCsrf, 'sec-fetch-site': 'cross-site' },
      body: JSON.stringify({ csrf: inboxCsrf }),
    })
    assert.equal(delCrossSite.status, 403)
    const delOk = await fetch(`${baseUrl}/inbox/${item3.id}/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': inboxCsrf, origin: baseUrl },
      body: JSON.stringify({ csrf: inboxCsrf }),
    })
    assert.equal(delOk.status, 200)
    assert.deepEqual(await delOk.json(), { removed: true, id: item3.id })
    await assert.rejects(fs.stat(path.join(dataDir, 'inbox', `${item3.id}.json`)), { code: 'ENOENT' })
  }))

test('OAuth discovery, consent, revocation and rate limits', async () => {
  // OAuth discovery HTTP endpoints, local-loopback approval redirect, deny/mismatch, cross-origin/remote blocking, POST /revoke
  await withServer(async ({ server, baseUrl, token }) => {
    const port = server.address().port

    // All 4 discovery endpoints return 200 JSON with expected fields
    const prRoot = await (await fetch(`${baseUrl}/.well-known/oauth-protected-resource`)).json()
    assert.equal(prRoot.resource, baseUrl)
    assert.deepEqual(prRoot.authorization_servers, [baseUrl])
    assert.deepEqual(prRoot.scopes_supported, ['vault'])
    assert.deepEqual(prRoot.bearer_methods_supported, ['header'])

    const prMcp = await (await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`)).json()
    assert.equal(prMcp.resource, `${baseUrl}/mcp`)
    assert.deepEqual(prMcp.authorization_servers, [baseUrl])

    for (const p of ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration']) {
      const r = await fetch(`${baseUrl}${p}`)
      assert.equal(r.status, 200)
      const j = await r.json()
      assert.equal(j.issuer, baseUrl)
      assert.equal(j.authorization_endpoint, `${baseUrl}/authorize`)
      assert.equal(j.token_endpoint, `${baseUrl}/token`)
      assert.equal(j.registration_endpoint, `${baseUrl}/register`)
      assert.equal(j.revocation_endpoint, `${baseUrl}/revoke`)
      assert.equal(j.authorization_response_iss_parameter_supported, true)
      assert.equal(j.client_id_metadata_document_supported, false)
      assert.equal(j.service_documentation, undefined)
      assert.deepEqual(j.code_challenge_methods_supported, ['S256'])
      assert.deepEqual(j.token_endpoint_auth_methods_supported, ['none'])
    }

    // Non-loopback Host header rejected on local-only admin routes
    const badHostStatus = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/', headers: { Host: 'evil.example.com' } }, (res) => {
        res.resume()
        resolve(res.statusCode)
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(badHostStatus, 403)

    // DCR rejects disallowed redirect URI over HTTP
    const badReg = await fetch(`${baseUrl}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://evil.example.com/cb'] }),
    })
    assert.equal(badReg.status, 400)

    // --- A1: OAuth flow is approved ONLY on the local loopback /oauth/authorize page ---
    const redirectUri = 'http://127.0.0.1:9998/cb'
    const { reg, verifier, g } = await startOAuth(baseUrl, { redirectUri, state: 'rv' })

    // Public GET /authorize only 302-redirects to the local page; no consent form, no code
    assert.equal(g.status, 302)
    const localConsentUrl = g.headers.get('location')
    const loc = new URL(localConsentUrl)
    assert.equal(loc.origin, baseUrl)
    assert.equal(loc.pathname, '/oauth/authorize')
    const requestId = loc.searchParams.get('request')
    assert.ok(requestId && requestId.length >= 32)
    assert.equal(loc.searchParams.get('code'), null)

    // Remote attacker (proxied headers) cannot reach local consent or public POST /authorize
    const remoteGetConsent = await fetch(localConsentUrl, { headers: { 'cf-ray': 'attacker-ray', 'cf-connecting-ip': '203.0.113.5' } })
    assert.equal(remoteGetConsent.status, 403)
    const xffConsent = await fetch(localConsentUrl, { headers: { 'x-forwarded-for': '203.0.113.5' } })
    assert.equal(xffConsent.status, 403)
    const remotePostAuthorize = await fetch(`${baseUrl}/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-ray': 'attacker-ray' },
      body: new URLSearchParams({ request: requestId, csrf: 'guessed', decision: 'approve' }),
    })
    assert.equal(remotePostAuthorize.status, 405)
    const remotePostConsent = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': '203.0.113.5' },
      body: new URLSearchParams({ request: requestId, csrf: 'guessed', decision: 'approve' }),
    })
    assert.equal(remotePostConsent.status, 403)
    const guessedToken = await fetch(`${baseUrl}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: 'guessed-code',
        code_verifier: verifier,
        client_id: reg.client_id,
        redirect_uri: redirectUri,
      }),
    })
    assert.equal(guessedToken.status, 400)

    // Remote GET /authorize still only redirects to localhost (never renders a form or issues a code)
    const remoteAuthGet = await fetch(
      `${baseUrl}/authorize?` +
        new URLSearchParams({
          response_type: 'code',
          client_id: reg.client_id,
          redirect_uri: redirectUri,
          code_challenge: sha256Base64Url(randomToken(32)),
          code_challenge_method: 'S256',
          state: 'remote',
        }),
      { redirect: 'manual', headers: { 'cf-connecting-ip': '203.0.113.5' } },
    )
    assert.equal(remoteAuthGet.status, 302)
    assert.equal(new URL(remoteAuthGet.headers.get('location')).origin, baseUrl)

    // Local consent page renders with CSRF (only local handler does this)
    const consentPage = await fetch(localConsentUrl)
    assert.equal(consentPage.status, 200)
    const consentHtml = await consentPage.text()
    assert.match(consentHtml, /action="\/oauth\/authorize"/)
    const form = oauthFormFromHtml(consentHtml)
    assert.equal(form.request, requestId)

    // Cross-origin / cross-site approval POST is rejected and does NOT consume the pending request
    const crossOriginApprove = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://127.0.0.1:1' },
      body: new URLSearchParams({ request: form.request, csrf: form.csrf, decision: 'approve' }),
    })
    assert.equal(crossOriginApprove.status, 403)
    const crossSiteApprove = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'same-site' },
      body: new URLSearchParams({ request: form.request, csrf: form.csrf, decision: 'approve' }),
    })
    assert.equal(crossSiteApprove.status, 403)
    assert.equal((await fetch(localConsentUrl)).status, 200)

    // Wrong CSRF rejected (403 HTML), pending still alive
    const wrongCsrfPost = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: baseUrl },
      body: new URLSearchParams({ request: form.request, csrf: 'wrong', decision: 'approve' }),
    })
    assert.equal(wrongCsrfPost.status, 403)

    // Exact-origin local approval -> 302 back to registered redirect URI with code + state + iss
    const p = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: baseUrl,
        'sec-fetch-site': 'same-origin',
      },
      body: new URLSearchParams({ request: form.request, csrf: form.csrf, decision: 'approve' }),
    })
    assert.equal(p.status, 302)
    const cb = new URL(p.headers.get('location'))
    assert.equal(cb.origin + cb.pathname, redirectUri)
    const code = cb.searchParams.get('code')
    assert.ok(code)
    assert.equal(cb.searchParams.get('state'), 'rv')
    assert.equal(cb.searchParams.get('iss'), baseUrl)

    // Replaying the same local consent request fails (single-use)
    const replayConsent = await fetch(localConsentUrl)
    assert.equal(replayConsent.status, 404)

    // Token exchange requires exact redirect_uri
    const missingRedirect = await fetch(`${baseUrl}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id: reg.client_id,
      }),
    })
    assert.equal(missingRedirect.status, 400)
    const wrongRedirect = await fetch(`${baseUrl}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id: reg.client_id,
        redirect_uri: 'http://127.0.0.1:9998/other',
      }),
    })
    assert.equal(wrongRedirect.status, 400)

    const tok = await (
      await fetch(`${baseUrl}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          code_verifier: verifier,
          client_id: reg.client_id,
          redirect_uri: redirectUri,
        }),
      })
    ).json()
    assert.ok(tok.access_token)
    assert.equal((await rpc(baseUrl, `Bearer ${tok.access_token}`, 'ping')).res.status, 200)

    // POST /revoke invalidates issued OAuth token
    const rev = await fetch(`${baseUrl}/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: tok.access_token }),
    })
    assert.equal(rev.status, 200)
    assert.equal((await rpc(baseUrl, `Bearer ${tok.access_token}`, 'ping')).res.status, 401)
  })

  // A2 HTTP rate limits on public /register and /authorize (429 + retry-after), per-IP buckets, loopback admin exempt
  await withServer(
    async ({ baseUrl }) => {
      const regBody = JSON.stringify({ redirect_uris: ['https://chatgpt.com/oauth/cb'] })
      const register = (ip, withHeaders = true) =>
        fetch(`${baseUrl}/register`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(withHeaders ? { 'cf-connecting-ip': ip, 'cf-ray': 'test-ray' } : {}),
          },
          body: regBody,
        })

      // Same remote IP: 2 allowed, 3rd -> 429 with retry-after
      assert.equal((await register('203.0.113.1')).status, 201)
      assert.equal((await register('203.0.113.1')).status, 201)
      const limited = await register('203.0.113.1')
      assert.equal(limited.status, 429)
      assert.equal(limited.headers.get('retry-after'), '60')
      const limitedBody = await limited.json()
      assert.equal(limitedBody.error, 'too_many_requests')

      // Different remote IP has its own bucket
      assert.equal((await register('203.0.113.2')).status, 201)

      // Public GET /authorize is rate limited too
      const authUrl = `${baseUrl}/authorize?client_id=missing`
      const cfHeaders = (ip) => ({ 'cf-connecting-ip': ip, 'cf-ray': 'test-ray' })
      const a1 = await fetch(authUrl, { headers: cfHeaders('203.0.113.9') })
      const a2 = await fetch(authUrl, { headers: cfHeaders('203.0.113.9') })
      assert.equal(a1.status, 400)
      assert.equal(a2.status, 400)
      const a3 = await fetch(authUrl, { headers: cfHeaders('203.0.113.9') })
      assert.equal(a3.status, 429)
      assert.equal(a3.headers.get('retry-after'), '60')
      assert.equal((await a3.json()).error, 'too_many_requests')
      // Different IP unaffected
      const otherIp = await fetch(authUrl, { headers: cfHeaders('203.0.113.10') })
      assert.equal(otherIp.status, 400)

      // A bare cf-connecting-ip without cf-ray is not trusted: it falls back to the
      // proxy-appended X-Forwarded-For entry (or socket), so rotating the spoofed header
      // does not mint fresh buckets.
      for (let i = 0; i < 3; i++) {
        const spoof = await fetch(`${baseUrl}/register`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'cf-connecting-ip': `198.51.100.${i + 1}`,
            'x-forwarded-for': `10.0.0.${i + 1}, 192.0.2.50`,
          },
          body: regBody,
        })
        assert.equal(spoof.status, i < 2 ? 201 : 429)
      }

      // Direct loopback requests are NOT rate limited (admin + local DCR)
      assert.equal((await fetch(`${baseUrl}/`)).status, 200)
      for (let i = 0; i < 4; i++) {
        assert.equal((await register('ignored', false)).status, 201)
      }
    },
    { rateLimit: { registerMax: 2, authorizeMax: 2, windowMs: 60_000 } },
  )
})

test('Restrict dashboard and static tokens to local clients', async () => {
  // local-only admin routes block proxied headers and non-loopback hosts, and revoke-all works
  await withServer(async ({ server, baseUrl, dataDir }) => {
    // Proxy header blocked even on localhost
    const proxied = await fetch(`${baseUrl}/upload`, { headers: { 'cf-ray': 'fake-ray' } })
    assert.equal(proxied.status, 403)

    const fwd = await fetch(`${baseUrl}/inbox`, { headers: { 'x-forwarded-for': '1.2.3.4' } })
    assert.equal(fwd.status, 403)

    const proxiedConsent = await fetch(`${baseUrl}/oauth/authorize?request=abc`, { headers: { 'cf-ray': 'fake-ray' } })
    assert.equal(proxiedConsent.status, 403)

    // OAuth end-to-end via HTTP local approval -> revoke-all -> token invalid
    const redirectUri = 'http://127.0.0.1:9999/cb'
    const { reg, verifier, g } = await startOAuth(baseUrl, { redirectUri, state: 's' })
    assert.equal(g.status, 302)
    const localUrl = g.headers.get('location')
    const pageHtml = await (await fetch(localUrl)).text()
    const form = oauthFormFromHtml(pageHtml)
    const authPost = await fetch(`${baseUrl}/oauth/authorize`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: baseUrl },
      body: new URLSearchParams({ request: form.request, csrf: form.csrf, decision: 'approve' }),
    })
    assert.equal(authPost.status, 302)
    const callback = new URL(authPost.headers.get('location'))
    assert.equal(callback.origin + callback.pathname, redirectUri)
    const code = callback.searchParams.get('code')
    assert.ok(code)

    const tok = await (
      await fetch(`${baseUrl}/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          code_verifier: verifier,
          client_id: reg.client_id,
          redirect_uri: redirectUri,
        }),
      })
    ).json()
    assert.ok(tok.access_token)

    // Works before revoke
    const okCall = await rpc(baseUrl, `Bearer ${tok.access_token}`, 'ping')
    assert.equal(okCall.res.status, 200)

    const publicOAuth = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + tok.access_token, 'cf-ray': 'tunnel', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    assert.equal(publicOAuth.status, 200)

    // Revoke without admin token -> 401
    const unauthRevoke = await fetch(`${baseUrl}/admin/revoke-all`, { method: 'POST' })
    assert.equal(unauthRevoke.status, 401)

    // Revoke with admin token -> 200 and token invalidated
    const adminToken = (await fs.readFile(path.join(dataDir, 'admin.token'), 'utf8')).trim()
    const doRevoke = await fetch(`${baseUrl}/admin/revoke-all`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}` },
    })
    assert.equal(doRevoke.status, 200)

    const revokedCall = await rpc(baseUrl, `Bearer ${tok.access_token}`, 'ping')
    assert.equal(revokedCall.res.status, 401)
  })

  // static bearer tokens cannot mutate over a proxy or a public host
  await withServer(async ({ baseUrl, token, root }) => {
    for (const headers of [{ 'cf-ray': 'test' }, { 'x-forwarded-for': '203.0.113.2' }, { host: 'public.example' }]) {
      const status = await new Promise((resolve, reject) => {
        const req = http.request(baseUrl + '/mcp', { method: 'POST', headers: {
          ...headers, authorization: 'Bearer ' + token, 'content-type': 'application/json',
        } }, res => { res.resume(); resolve(res.statusCode) })
        req.on('error', reject)
        req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'create', arguments: { path: 'Unsafe.md', content: 'x' } } }))
      })
      assert.equal(status, 401)
    }
    assert.deepEqual(await fs.readdir(root), [])
  })

  // dashboard has no write queue, retired routes are absent and authenticated writes execute directly
  await withServer(async ctx => {
    assert.doesNotMatch(await (await fetch(ctx.baseUrl)).text(), /pending write|approve\//i)
    assert.equal((await fetch(ctx.baseUrl + '/approve/abc')).status, 404)
    assert.equal((await callTool(ctx)('create', { path: 'Direct.md', content: 'private text' })).verified, true)
    assert.doesNotMatch(JSON.stringify(ctx.logs), /private text/)
  })
})

const callTool = ({ baseUrl, token }) => async (name, args = {}) => {
  const { json } = await rpc(baseUrl, 'Bearer ' + token, 'tools/call', { name, arguments: args })
  return JSON.parse(json.result.content[0].text)
}

test('Batch limits, chained versions, move results and partial failures', () =>
  withServer(async ctx => {
    // GYOB batches chain versions, stop at conflicts and return compact verified results
    {
      const call = callTool(ctx)
      const result = await call('batch', { operations: [
        { tool: 'create', arguments: { path: 'A/Q.md', content: 'one' } },
        { tool: 'append', arguments: { path: 'A/Q.md', expected_version: '$previous', content: 'two' } },
        { tool: 'delete', arguments: { path: 'A/Q.md', expected_version: 'stale' } },
        { tool: 'mkdir', arguments: { path: 'Skipped' } },
      ] })
      assert.equal(result.status, 'partial')
      assert.equal(result.failed.index, 2)
      assert.equal(result.skipped, 1)
      assert.equal(result.completed[1].verified, true)
      assert.ok(!JSON.stringify(result).includes('one'))
      const { notes } = await call('read_many', { paths: ['A/Q.md'] })
      assert.equal(notes[0].markdown, 'one\n\ntwo')
      assert.equal(notes[0].version, result.completed[1].version)
      const page = await call('inventory', { limit: 1 })
      assert.equal(page.next_offset, 1)
      assert.deepEqual((await call('inventory', { offset: 1 })).entries.map(e => e.path), ['A/Q.md'])
      const deleted = await call('delete', { path: 'A/Q.md', expected_version: notes[0].version })
      assert.equal(deleted.verified, true)
      assert.equal(await fs.readFile(path.join(ctx.root, deleted.archivedTo), 'utf8'), notes[0].markdown)
    }

    // grouped reads and edits enforce bounds and reject nested batches
    {
      const v = ctx.server.bridge.vault
      await assert.rejects(v.readMany(Array(26).fill('x.md')))
      await assert.rejects(v.inventory('', 0, 1001))
      await v.create('a.md', 'x'.repeat(1000001))
      await v.create('b.md', 'y'.repeat(1000001))
      assert.deepEqual((await v.readMany(['a.md', 'b.md'])).remaining, ['b.md'])
      const result = await callTool(ctx)('batch', { operations: [{ tool: 'batch', arguments: {} }] })
      assert.equal(result.status, 'failed')
    }

    // move exposes verified versions for moved and repaired notes, usable only by matching path and index
    {
      const call = callTool(ctx)
      const v = ctx.server.bridge.vault
      await v.create('Old.md', 'private text')
      await v.create('Ref.md', '[[Old]]')
      await v.create('Other.md', 'untouched')
      const result = await call('batch', { operations: [
        { tool: 'move', arguments: { from: 'Old.md', to: 'New.md' } },
        { tool: 'mkdir', arguments: { path: 'Work' } },
        { tool: 'append', arguments: { path: 'Ref.md', expected_version: '$move:0', content: 'added' } },
        { tool: 'append', arguments: { path: 'Other.md', expected_version: '$move:0', content: 'bad' } },
      ] })
      assert.equal(result.failed.index, 3)
      assert.doesNotMatch(JSON.stringify(result), /private text/)
      const notes = result.completed[0].affectedNotes
      assert.equal(notes.find(n => n.path === 'New.md').version, await v.version('New.md'))
      assert.equal((await v.read('Ref.md')).content, '[[New]]\n\nadded')
      await assert.rejects(v.append('Ref.md', 'stale', notes.find(n => n.path === 'Ref.md').version), /conflict/)
      assert.equal((await v.read('Other.md')).content, 'untouched')
    }
  }))

test('Inventory and reviewed folder deletion to recoverable trash', () =>
  withServer(async ctx => {
    // recursive trash preserves nested files and excludes hidden trash from inventory
    {
      const call = callTool(ctx)
      await call('create', { path: 'Exam Practice/Sub/Test.md', content: 'keep me' })
      const v = ctx.server.bridge.vault
      await assert.rejects(v.delete('Exam Practice'), /recursive/)
      const review = await call('inventory', { folder: 'Exam Practice', review_delete: true })
      const deleted = await call('delete', { path: 'Exam Practice/', recursive: true, expected_version: review.version })
      assert.equal(deleted.verified, true)
      assert.equal(await fs.readFile(path.join(ctx.root, deleted.archivedTo, 'Sub/Test.md'), 'utf8'), 'keep me')
      assert.deepEqual((await call('inventory')).entries, [])
      await assert.rejects(v.delete('.gyob-trash', undefined, true))
      await assert.rejects(v.delete('/', undefined, true))
    }

    // folder review binds nested contents, names and additions, while emptied folders need no version
    {
      const v = ctx.server.bridge.vault
      const call = callTool(ctx)
      await v.create('Plan/Sub/Q.md', 'one')
      const review = () => call('inventory', { folder: 'Plan', review_delete: true, limit: 1 })
      const before = await review()
      assert.equal(before.count, 2)
      assert.equal(before.next_offset, 1)
      await assert.rejects(v.delete('Plan', undefined, true), /version conflict/)
      await fs.writeFile(path.join(ctx.root, 'Plan/Sub/Q.md'), 'two')
      await assert.rejects(v.delete('Plan', before.version, true), /version conflict/)
      const changed = await review()
      await v.mkdir('Plan/Sub/Extra')
      await assert.rejects(v.delete('Plan', changed.version, true), /version conflict/)
      const added = await review()
      await v.move('Plan/Sub/Q.md', 'Plan/Sub/T.md')
      await assert.rejects(v.delete('Plan', added.version, true), /version conflict/)
      await v.move('Plan/Sub', 'Saved')
      assert.equal((await v.delete('Plan')).verified, true)
    }
  }))

test('recursive trash refuses hidden entries, junctions, hardlinks and redirected trash', () =>
  withServer(async ({ server, root, dataDir }) => {
    const v = server.bridge.vault
    await v.create('A/B/test.md', 'keep')
    const child = path.join(root, 'A/B')
    await fs.writeFile(path.join(child, '.secret'), 'x')
    await assert.rejects(v.delete('A', undefined, true), /hidden/)
    await fs.unlink(path.join(child, '.secret'))
    await fs.link(path.join(child, 'test.md'), path.join(child, 'alias.md'))
    await assert.rejects(v.delete('A', undefined, true), /Unsafe/)
    await fs.unlink(path.join(child, 'alias.md'))
    await fs.symlink(dataDir, path.join(child, 'outside'), 'junction')
    await assert.rejects(v.delete('A', undefined, true), /Symlinks/)
    await fs.unlink(path.join(child, 'outside'))
    await fs.symlink(dataDir, path.join(root, '.gyob-trash'), 'junction')
    const review = await v.inventory('A', 0, 500, true)
    await assert.rejects(v.delete('A', review.version, true), /Unsafe/)
    assert.equal((await v.read('A/B/test.md')).content, 'keep')
  }))

test('Explicit file storage, placement, collisions and link repair', async () => {
  // image ignores folder prefixes and places a native embed at a unique anchor
  await withServer(async ctx => {
    const call = callTool(ctx)
    const note = await call('create', { path: 'Unit/N.md', content: '# Header\nText  \n' })
    const args = { note: note.path, name: 'Attachments/test.png', base64: TINY_PNG_B64, expected_version: note.version }
    await assert.rejects(ctx.server.bridge.vault.image(args.name, note.path, note.version, { ...args, insert_after: 'missing' }), /anchor/)
    const result = await call('image', { ...args, storage: 'file', insert_after: '# Header' })
    assert.equal(result.asset.path, 'Unit/test.png')
    assert.equal(result.markdown, '# Header\n\n![[test.png]]\n\nText  \n')
    assert.deepEqual(await fs.readdir(ctx.root), ['Unit'])
  })

  // image names stay unambiguous across root and subfolders and moves repair the intended link
  await withServer(async ({ server }) => {
    const v = server.bridge.vault
    const add = async path => {
      const n = await v.create(path, 'body')
      return v.image('shot.png', path, n.version, { storage: 'file', base64: TINY_PNG_B64 })
    }
    const first = await add('One/A.md')
    const root = await add('Root.md')
    const other = await add('Two/B.md')
    assert.equal(first.asset.path, 'One/shot.png')
    assert.equal(root.asset.path, 'shot-2.png')
    assert.equal(other.asset.path, 'Two/shot-3.png')
    await v.move(root.asset.path, 'Moved/root.png')
    assert.match((await v.read('Root.md')).content, /Moved\/root.png/)
    assert.equal((await v.read('One/A.md')).content, first.content)
    assert.equal((await v.read('Two/B.md')).content, other.content)
  })
})

test('placement rejects fragments, protected lines, multiline spans and unclosed blocks without creating assets', () =>
  withServer(async ({ server, root }) => {
    const v = server.bridge.vault
    const ticks = String.fromCharCode(96)
    for (const [content, insert_after] of [
      ['inline ' + ticks + 'word' + ticks, 'word'],
      ['prefix Heading', 'Heading'], ['Here\nHere', 'Here'],
      ['---\ntitle: Test\n---\nBody', 'title: Test'],
      ['<!--\nHidden\n-->', 'Hidden'], ['%%\nHidden\n%%', 'Hidden'],
      ['~~~js\nHidden\n~~~', 'Hidden'], ['$$\nx\n$$', 'x'],
      [ticks + 'one\ntwo\nthree' + ticks, 'two'],
      ['---\ntitle: unfinished'], ['<!-- open'], ['%% open'], ['~~~\nopen'], ['$$\nopen'],
    ]) {
      const note = await v.create('Note.md', content)
      await assert.rejects(v.image('bad.png', note.path, note.version, { storage: 'file', base64: TINY_PNG_B64, insert_after }), /anchor|placement/i)
      assert.deepEqual(await fs.readdir(root), ['Note.md'])
      await fs.unlink(path.join(root, note.path))
    }
    const note = await v.create('Note.md', '---\r\ntitle: Test\r\n---\r\nHeading\r\nBody')
    const image = await v.image('good.png', note.path, note.version, { storage: 'file', base64: TINY_PNG_B64, insert_after: 'Heading' })
    assert.ok(image.content.includes('Heading\r\n\r\n![[good.png]]\r\n\r\nBody'))
  }))

test('Inline screenshots, safe placement, compact edits, moves and size limits', () =>
  withServer(async ctx => {
    // inline batch placement, compact MCP reads and lossless edits across moves
    {
      const call = callTool(ctx)
      const v = ctx.server.bridge.vault
      const note = 'Unit/N.md'
      const batch = await call('batch', { operations: [
        { tool: 'create', arguments: { path: note, content: 'Heading\r\nBody' } },
        { tool: 'image', arguments: { note, name: 'Assets/test.png', base64: TINY_PNG_B64, insert_after: 'Heading', expected_version: '$previous' } },
        { tool: 'patch', arguments: { path: note, find: 'Body', replacement: 'Edited', expected_version: '$previous' } },
      ] })
      assert.equal(batch.verified, true, JSON.stringify(batch))
      const disk = () => fs.readFile(path.join(ctx.root, note), 'utf8')
      const embed = '![image](data:image/png;base64,' + TINY_PNG_B64 + ')'
      assert.equal(await disk(), 'Heading\r\n\r\n' + embed + '\r\n\r\nEdited')
      assert.deepEqual(await fs.readdir(path.join(ctx.root, 'Unit')), ['N.md'])
      const read = await call('read', { path: note })
      const many = await call('read_many', { paths: [note] })
      assert.equal(many.notes[0].markdown, read.markdown)
      const search = await call('search', { query: 'Edited' })
      assert.deepEqual(await call('search', { query: TINY_PNG_B64.slice(0, 20) }), [])
      const args = { path: note, content: read.markdown + ' again', expected_version: read.version }
      const preview = await call('preview', args)
      assert.ok(!JSON.stringify({ batch, read, many, search, preview }).includes(TINY_PNG_B64))
      for (const bad of ['lost', '~~~\n' + read.markdown + '\n~~~', read.markdown.repeat(2), read.markdown.replace('gyob-image:', 'gyob-image:f'), read.markdown.replace('![image]', '')])
        await assert.rejects(v.update(note, bad, read.version), /reference/)
      await v.create('Fence.md', '~~~\nexample\n~~~')
      const fence = await v.read('Fence.md')
      assert.equal((await v.image(undefined, 'Fence.md', fence.version, { base64: TINY_PNG_B64 })).embedAdded, true)
      const updated = await call('update', args)
      assert.equal(updated.version, preview.proposedVersion)
      const retry = await v.image(undefined, note, updated.version, { base64: TINY_PNG_B64, insert_after: 'Heading' })
      assert.equal(retry.embedAdded, false)
      await v.move(note, 'Moved.md')
      assert.equal(await fs.readFile(path.join(ctx.root, 'Moved.md'), 'utf8'), 'Heading\r\n\r\n' + embed + '\r\n\r\nEdited again')
    }

    // large inline images use bounded disk space and remain editable
    {
      const v = ctx.server.bridge.vault
      const n = await v.create('Big.md', 'Heading')
      const bytes = Buffer.alloc(6500000)
      Buffer.from(TINY_PNG_B64, 'base64').copy(bytes)
      const img = await v.image(undefined, n.path, n.version, { bytes })
      assert.ok(img.size > 2000000)
      assert.ok((await v.readMany([n.path])).notes[0].markdown.length < 200)
      const edited = await v.append(n.path, 'End', img.version)
      await assert.rejects(v.image(undefined, n.path, edited.version, { bytes }), /maximum size/)
      assert.equal(await v.version(n.path), edited.version)
      assert.deepEqual((await fs.readdir(ctx.root, { recursive: true })).sort(), ['Big.md', 'Fence.md', 'Moved.md', 'Unit'])
    }
  }))

test('Dashboard records real calls without exposing arguments or serving activity through the tunnel', () =>
  withServer(async ctx => {
    const call = callTool(ctx)
    await call('list')
    await call('create', { path: 'Private.md', content: 'secret note' })
    await rpc(ctx.baseUrl, 'Bearer ' + ctx.token, 'tools/call', { name: 'read', arguments: { path: 'Missing.md' } })
    const page = await fetch(ctx.baseUrl)
    const html = await page.text()
    assert.match(page.headers.get('content-security-policy'), /script-src 'nonce-/)
    assert.doesNotMatch(html, /Private\.md|secret note|Missing\.md|Sample data/)
    const { events } = JSON.parse(html.match(/const snapshot = (.*)/)[1])
    assert.deepEqual(events.map(e => [e.tool, e.write, !!e.error]), [
      ['list', false, false], ['create', true, false], ['read', false, true],
    ])
    assert.ok(events.every(e => e.time && e.ms >= 0 && !e.skill))
    assert.equal((await fetch(ctx.baseUrl, { headers: { 'x-forwarded-for': '203.0.113.1' } })).status, 403)
  }))

test('Activity storage recovers without interrupting MCP or hiding later calls', () =>
  withServer(async ctx => {
    const file = path.join(ctx.dataDir, 'activity')
    await fs.writeFile(file, 'obstructed')
    const call = callTool(ctx)
    await call('list')
    await fs.unlink(file)
    await call('list')
    await fs.rename(file, file + '-unavailable')
    await call('list')
    await call('list')
    const html = await (await fetch(ctx.baseUrl)).text()
    const snapshot = JSON.parse(html.match(/const snapshot = (.*)/)[1])
    assert.equal(snapshot.available, true)
    assert.equal(snapshot.incomplete, true)
    assert.equal(snapshot.events.length, 1)
  }))
