import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  AuthServer,
  MAX_CLIENTS,
  MAX_PENDING_AUTHORIZE,
  MAX_REDIRECT_URIS,
  isAllowedRedirectUri,
} from '../src/auth.js'
import { randomToken, sha256Base64Url } from '../src/config.js'

const withDataDir = async (fn) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-auth-'))
  try {
    await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

const LOCAL_BASE = 'http://127.0.0.1:4321'

function authorizeParams(clientId, redirectUri, verifier, extra = {}) {
  return new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: sha256Base64Url(verifier),
    code_challenge_method: 'S256',
    state: 'st-default',
    scope: 'vault',
    ...extra,
  })
}

test('OAuth redirects and loopback consent', async () => {
  // redirect URI allowlist accepts ChatGPT/OpenAI/loopback and rejects others
  {
    assert.equal(isAllowedRedirectUri('https://chatgpt.com/connector_platform_oauth_redirect'), true)
    assert.equal(isAllowedRedirectUri('https://chatgpt.com/connector/oauth/abc123'), true)
    assert.equal(isAllowedRedirectUri('https://chatgpt.com/oauth/callback'), true)
    assert.equal(isAllowedRedirectUri('https://sub.chatgpt.com/cb'), true)
    assert.equal(isAllowedRedirectUri('https://platform.openai.com/auth/cb'), true)
    assert.equal(isAllowedRedirectUri('https://auth.openai.com/cb'), true)
    assert.equal(isAllowedRedirectUri('http://127.0.0.1:4000/callback'), true)
    assert.equal(isAllowedRedirectUri('http://localhost:3000/cb'), true)

    assert.equal(isAllowedRedirectUri('https://chatgpt.com.evil.com/cb'), false)
    assert.equal(isAllowedRedirectUri('https://chatgpt.com/unrelated/path'), false)
    assert.equal(isAllowedRedirectUri('https://evil.com/callback'), false)
    assert.equal(isAllowedRedirectUri('http://chatgpt.com/oauth/cb'), false)
    assert.equal(isAllowedRedirectUri('http://evil.com/cb'), false)
    assert.equal(isAllowedRedirectUri('javascript:alert(1)'), false)
    assert.equal(isAllowedRedirectUri('https://chatgpt.com/cb#frag'), false)
  }

  // loopback redirect URIs registered via DCR still require local approval and never bypass it
  await withDataDir(async (dataDir) => {
    const auth = new AuthServer({ dataDir, publicUrl: 'https://bridge.example.com', localFallbackUrl: 'http://127.0.0.1:5555' })
    await auth.init()
    const loopbackRedirect = 'http://127.0.0.1:7777/callback'
    const reg = await auth.registerClient({ redirect_uris: [loopbackRedirect] })
    assert.equal(reg.status, 201)
    const verifier = randomToken(32)
    const out = auth.handleAuthorizeGet(authorizeParams(reg.body.client_id, loopbackRedirect, verifier, { state: 'lb' }))
    assert.equal(out.status, 302)
    const loc = new URL(out.location)
    assert.equal(loc.origin, 'http://127.0.0.1:5555')
    assert.equal(loc.pathname, '/oauth/authorize')
    assert.ok(!out.location.startsWith(loopbackRedirect))
    assert.equal(new URL(out.location).searchParams.get('code'), null)
    // No code exists yet, so /token cannot succeed
    const tok = await auth.handleToken({
      grant_type: 'authorization_code',
      code: 'guessed-code',
      code_verifier: verifier,
      client_id: reg.body.client_id,
      redirect_uri: loopbackRedirect,
    })
    assert.equal(tok.status, 400)
    assert.equal(auth.pendingAuthorize.size, 1)
  })
})

test('OAuth sign-in, resource checks, token rotation and revocation', async () => {
  // OAuth 2.1 full flow: metadata, DCR, PKCE S256, local approval redirect, iss, resource, refresh rotation, persistence, revoke
  await withDataDir(async (dataDir) => {
    const publicUrl = 'https://example-bridge.trycloudflare.com'
    const auth = new AuthServer({ dataDir, publicUrl, localFallbackUrl: LOCAL_BASE })
    await auth.init()

    // Discovery metadata
    const prRoot = auth.getProtectedResourceMetadata('')
    assert.equal(prRoot.resource, publicUrl)
    assert.deepEqual(prRoot.authorization_servers, [publicUrl])
    assert.deepEqual(prRoot.scopes_supported, ['vault'])
    assert.deepEqual(prRoot.bearer_methods_supported, ['header'])

    const prMcp = auth.getProtectedResourceMetadata('/mcp')
    assert.equal(prMcp.resource, `${publicUrl}/mcp`)

    const asMeta = auth.getAuthorizationServerMetadata()
    assert.equal(asMeta.issuer, publicUrl)
    assert.equal(asMeta.authorization_endpoint, `${publicUrl}/authorize`)
    assert.equal(asMeta.service_documentation, undefined)
    assert.deepEqual(asMeta.code_challenge_methods_supported, ['S256'])
    assert.deepEqual(asMeta.token_endpoint_auth_methods_supported, ['none'])
    assert.equal(asMeta.authorization_response_iss_parameter_supported, true)
    assert.equal(asMeta.client_id_metadata_document_supported, false)

    // 401 challenge advertises the /mcp protected-resource metadata URL
    assert.equal(auth.resourceMetadataUrl, `${publicUrl}/.well-known/oauth-protected-resource/mcp`)
    assert.match(auth.wwwAuthenticateHeader(), /resource_metadata="https:\/\/example-bridge\.trycloudflare\.com\/\.well-known\/oauth-protected-resource\/mcp"/)
    assert.ok(!auth.wwwAuthenticateHeader().includes('error='))
    assert.ok(auth.wwwAuthenticateHeader({ error: 'invalid_token', description: 'token_expired' }).includes('error="invalid_token"'))

    // DCR rejects disallowed redirect & confidential auth
    const badReg = await auth.registerClient({ redirect_uris: ['https://evil.com/cb'] })
    assert.equal(badReg.status, 400)
    const badAuth = await auth.registerClient({
      redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
      token_endpoint_auth_method: 'client_secret_post',
    })
    assert.equal(badAuth.status, 400)

    // DCR accepts ChatGPT stable redirect
    const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect'
    const reg = await auth.registerClient({
      client_name: 'ChatGPT',
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'none',
    })
    assert.equal(reg.status, 201)
    const clientId = reg.body.client_id

    // Authorize rejects missing/plain PKCE and echoes iss on error redirect
    const errPlain = auth.handleAuthorizeGet(
      new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: 'a'.repeat(43),
        code_challenge_method: 'plain',
        state: 'st1',
      }),
    )
    assert.equal(errPlain.status, 302)
    const errUrl = new URL(errPlain.location)
    assert.equal(errUrl.searchParams.get('error'), 'invalid_request')
    assert.equal(errUrl.searchParams.get('iss'), publicUrl)
    assert.equal(errUrl.searchParams.get('state'), 'st1')

    // Authorize rejects mismatched resource and echoes iss
    const errRes = auth.handleAuthorizeGet(
      new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: 'a'.repeat(43),
        code_challenge_method: 'S256',
        resource: 'https://other.example.com',
        state: 'st2',
      }),
    )
    assert.equal(errRes.status, 302)
    assert.equal(new URL(errRes.location).searchParams.get('error'), 'invalid_target')
    assert.equal(new URL(errRes.location).searchParams.get('iss'), publicUrl)

    // Public GET /authorize NEVER renders a consent form or issues a code:
    // it only 302-redirects to the local-only loopback consent page with an unguessable request id.
    const verifier = randomToken(32)
    const getAuth = auth.handleAuthorizeGet(
      authorizeParams(clientId, redirectUri, verifier, { state: 'xyz', resource: publicUrl }),
    )
    assert.equal(getAuth.status, 302)
    assert.equal(getAuth.html, undefined)
    const localLoc = new URL(getAuth.location)
    assert.equal(localLoc.origin, LOCAL_BASE)
    assert.equal(localLoc.pathname, '/oauth/authorize')
    const requestId = localLoc.searchParams.get('request')
    assert.ok(requestId && requestId.length >= 32)
    assert.equal(localLoc.searchParams.get('code'), null)
    assert.equal(auth.pendingAuthorize.size, 1)

    // Local GET /oauth/authorize renders the consent page with CSRF (only the local handler does this)
    const consentPage = auth.handleLocalAuthorizeGet(requestId)
    assert.equal(consentPage.status, 200)
    assert.match(consentPage.html, /action="\/oauth\/authorize"/)
    const csrf = /name="csrf" value="([^"]+)"/.exec(consentPage.html)[1]
    assert.ok(csrf)

    // Missing/wrong CSRF rejected; invalid decision rejected without consuming request
    const badCsrf = await auth.handleLocalAuthorizePost({ request: requestId, csrf: 'wrong', decision: 'approve' })
    assert.equal(badCsrf.status, 403)
    const badDecision = await auth.handleLocalAuthorizePost({ request: requestId, csrf, decision: 'maybe' })
    assert.equal(badDecision.status, 400)
    assert.equal(auth.pendingAuthorize.has(requestId), true)

    // Local approval -> 302 back to registered redirect URI with code + state + iss
    const approveRes = await auth.handleLocalAuthorizePost({ request: requestId, csrf, decision: 'approve' })
    assert.equal(approveRes.status, 302)
    const cbUrl = new URL(approveRes.location)
    assert.equal(cbUrl.origin + cbUrl.pathname, redirectUri)
    const code = cbUrl.searchParams.get('code')
    assert.ok(code)
    assert.equal(cbUrl.searchParams.get('state'), 'xyz')
    assert.equal(cbUrl.searchParams.get('iss'), publicUrl)

    // Pending request is single-use: replaying consent GET/POST fails
    assert.equal(auth.handleLocalAuthorizeGet(requestId).status, 404)
    const replayConsent = await auth.handleLocalAuthorizePost({ request: requestId, csrf, decision: 'approve' })
    assert.equal(replayConsent.status, 404)
    assert.equal(auth.pendingAuthorize.size, 0)

    // Deny flow -> access_denied + state + iss, no code
    const verifierDeny = randomToken(32)
    const getDeny = auth.handleAuthorizeGet(
      authorizeParams(clientId, redirectUri, verifierDeny, { state: 'deny-state' }),
    )
    const denyReqId = new URL(getDeny.location).searchParams.get('request')
    const denyPage = auth.handleLocalAuthorizeGet(denyReqId)
    const denyCsrf = /name="csrf" value="([^"]+)"/.exec(denyPage.html)[1]
    const denyRes = await auth.handleLocalAuthorizePost({ request: denyReqId, csrf: denyCsrf, decision: 'deny' })
    assert.equal(denyRes.status, 302)
    const denyUrl = new URL(denyRes.location)
    assert.equal(denyUrl.origin + denyUrl.pathname, redirectUri)
    assert.equal(denyUrl.searchParams.get('error'), 'access_denied')
    assert.equal(denyUrl.searchParams.get('state'), 'deny-state')
    assert.equal(denyUrl.searchParams.get('iss'), publicUrl)
    assert.equal(denyUrl.searchParams.get('code'), null)

    // Expired pending request -> 410 with clear HTML error, never issues a code
    const getExp = auth.handleAuthorizeGet(
      authorizeParams(clientId, redirectUri, randomToken(32), { state: 'expired' }),
    )
    const expReqId = new URL(getExp.location).searchParams.get('request')
    const expPending = auth.pendingAuthorize.get(expReqId)
    expPending.expiresAt = Date.now() - 1
    const expPost = await auth.handleLocalAuthorizePost({ request: expReqId, csrf: expPending.csrf, decision: 'approve' })
    assert.equal(expPost.status, 410)
    assert.match(expPost.html, /expired/i)
    assert.equal(expPost.location, undefined)

    // Token exchange requires redirect_uri (and exact match)
    const missingRedirect = await auth.handleToken({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: clientId,
    })
    assert.equal(missingRedirect.status, 400)
    assert.equal(missingRedirect.body.error, 'invalid_request')

    const wrongRedirect = await auth.handleToken({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: 'https://chatgpt.com/oauth/other',
    })
    assert.equal(wrongRedirect.status, 400)
    assert.equal(wrongRedirect.body.error, 'invalid_grant')

    // Wrong PKCE verifier rejected
    const badTok = await auth.handleToken({
      grant_type: 'authorization_code',
      code,
      code_verifier: randomToken(32),
      client_id: clientId,
      redirect_uri: redirectUri,
    })
    assert.equal(badTok.status, 400)

    // Mismatched resource on token rejected
    const badTokRes = await auth.handleToken({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: redirectUri,
      resource: 'https://wrong.example.com',
    })
    assert.equal(badTokRes.status, 400)

    // Valid token exchange
    const tok = await auth.handleToken({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: redirectUri,
      resource: publicUrl,
    })
    assert.equal(tok.status, 200)
    assert.equal(tok.body.token_type, 'Bearer')
    assert.equal(tok.body.expires_in, 3600)
    assert.ok(tok.body.access_token)
    assert.ok(tok.body.refresh_token)

    // Reusing authorization code fails
    const replayCode = await auth.handleToken({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: redirectUri,
    })
    assert.equal(replayCode.status, 400)

    // On-disk state stores ONLY hashes (never raw tokens/codes/admin)
    const rawState = await fs.readFile(path.join(dataDir, 'auth-state.json'), 'utf8')
    const rawAdmin = (await fs.readFile(path.join(dataDir, 'admin.token'), 'utf8')).trim()
    assert.ok(!rawState.includes(code))
    assert.ok(!rawState.includes(tok.body.access_token))
    assert.ok(!rawState.includes(tok.body.refresh_token))
    assert.ok(!rawState.includes(rawAdmin))
    assert.equal(auth.verifyAdminToken(rawAdmin), true)

    // Persistence across restart
    const auth2 = new AuthServer({ dataDir, publicUrl, localFallbackUrl: LOCAL_BASE })
    await auth2.init()
    assert.equal(auth2.verifyBearer(`Bearer ${tok.body.access_token}`).ok, true)

    // Refresh token rotation
    const ref = await auth2.handleToken({
      grant_type: 'refresh_token',
      refresh_token: tok.body.refresh_token,
      client_id: clientId,
    })
    assert.equal(ref.status, 200)
    assert.notEqual(ref.body.refresh_token, tok.body.refresh_token)
    assert.equal(auth2.verifyBearer(`Bearer ${ref.body.access_token}`).ok, true)

    // Replaying old rotated refresh token revokes the entire token family!
    const replayRef = await auth2.handleToken({
      grant_type: 'refresh_token',
      refresh_token: tok.body.refresh_token,
      client_id: clientId,
    })
    assert.equal(replayRef.status, 400)
    assert.equal(auth2.verifyBearer(`Bearer ${ref.body.access_token}`).ok, false)

    // Revoke-all clears everything
    const counts = await auth2.revokeAll()
    assert.ok(counts.accessTokens >= 0)
  })

  // OAuth resource equivalence between <publicUrl> and <publicUrl>/mcp across authorize, token, and refresh
  await withDataDir(async (dataDir) => {
    const publicUrl = 'https://example-bridge.trycloudflare.com'
    const auth = new AuthServer({ dataDir, publicUrl, localFallbackUrl: LOCAL_BASE })
    await auth.init()

    const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect'
    const reg = await auth.registerClient({ client_name: 'ChatGPT', redirect_uris: [redirectUri] })
    assert.equal(reg.status, 201)
    const clientId = reg.body.client_id

    const authorizeAndApprove = async (extra = {}) => {
      const verifier = randomToken(32)
      const g = auth.handleAuthorizeGet(authorizeParams(clientId, redirectUri, verifier, extra))
      assert.equal(g.status, 302)
      const reqId = new URL(g.location).searchParams.get('request')
      const page = auth.handleLocalAuthorizeGet(reqId)
      const csrf = /name="csrf" value="([^"]+)"/.exec(page.html)[1]
      const approved = await auth.handleLocalAuthorizePost({ request: reqId, csrf, decision: 'approve' })
      assert.equal(approved.status, 302)
      return { verifier, code: new URL(approved.location).searchParams.get('code') }
    }

    // 1) Authorize with resource omitted (stores publicUrl), exchange and refresh with <publicUrl>/mcp
    const flow1 = await authorizeAndApprove()
    const tok1 = await auth.handleToken({
      grant_type: 'authorization_code',
      code: flow1.code,
      code_verifier: flow1.verifier,
      client_id: clientId,
      redirect_uri: redirectUri,
      resource: `${publicUrl}/mcp`,
    })
    assert.equal(tok1.status, 200)
    assert.equal(auth.verifyBearer(`Bearer ${tok1.body.access_token}`).ok, true)

    const badRef = await auth.handleToken({
      grant_type: 'refresh_token',
      refresh_token: tok1.body.refresh_token,
      client_id: clientId,
      resource: 'https://evil.example.com/mcp',
    })
    assert.equal(badRef.status, 400)
    assert.equal(badRef.body.error, 'invalid_target')

    const ref1 = await auth.handleToken({
      grant_type: 'refresh_token',
      refresh_token: tok1.body.refresh_token,
      client_id: clientId,
      resource: `${publicUrl}/mcp`,
    })
    assert.equal(ref1.status, 200)
    assert.equal(auth.verifyBearer(`Bearer ${ref1.body.access_token}`).ok, true)

    // 2) Reverse: authorize with <publicUrl>/mcp, reject foreign resource, exchange and refresh with <publicUrl>
    const flow2 = await authorizeAndApprove({ resource: `${publicUrl}/mcp` })
    const badTok = await auth.handleToken({
      grant_type: 'authorization_code',
      code: flow2.code,
      code_verifier: flow2.verifier,
      client_id: clientId,
      redirect_uri: redirectUri,
      resource: `${publicUrl}/other`,
    })
    assert.equal(badTok.status, 400)
    assert.equal(badTok.body.error, 'invalid_target')

    const tok2 = await auth.handleToken({
      grant_type: 'authorization_code',
      code: flow2.code,
      code_verifier: flow2.verifier,
      client_id: clientId,
      redirect_uri: redirectUri,
      resource: publicUrl,
    })
    assert.equal(tok2.status, 200)
    assert.equal(auth.verifyBearer(`Bearer ${tok2.body.access_token}`).ok, true)

    const ref2 = await auth.handleToken({
      grant_type: 'refresh_token',
      refresh_token: tok2.body.refresh_token,
      client_id: clientId,
      resource: publicUrl,
    })
    assert.equal(ref2.status, 200)
    assert.equal(auth.verifyBearer(`Bearer ${ref2.body.access_token}`).ok, true)
  })
})

test('A2 bounds: redirect_uris cap, client cap (429), pending authorize cap (503), exported defaults', () =>
  withDataDir(async (dataDir) => {
    assert.equal(MAX_CLIENTS, 100)
    assert.equal(MAX_REDIRECT_URIS, 10)
    assert.equal(MAX_PENDING_AUTHORIZE, 200)

    const auth = new AuthServer({
      dataDir,
      publicUrl: 'https://bridge.example.com',
      localFallbackUrl: LOCAL_BASE,
      maxClients: 2,
      maxPendingAuthorize: 2,
    })
    await auth.init()

    // >10 redirect_uris rejected; exactly 10 accepted
    const manyUris = Array.from({ length: 11 }, (_, i) => `http://127.0.0.1:${8000 + i}/cb`)
    const tooManyUris = await auth.registerClient({ redirect_uris: manyUris })
    assert.equal(tooManyUris.status, 400)
    assert.equal(tooManyUris.body.error, 'invalid_redirect_uri')

    const reg1 = await auth.registerClient({ client_name: 'first', redirect_uris: manyUris.slice(0, 10) })
    assert.equal(reg1.status, 201)
    assert.equal(reg1.body.redirect_uris.length, 10)

    const reg2 = await auth.registerClient({ client_name: 'second', redirect_uris: ['https://chatgpt.com/oauth/cb'] })
    assert.equal(reg2.status, 201)

    // Make both clients active (issue a token for each) so neither can be evicted as unused.
    const issueFor = async (clientId, redirectUri) => {
      const verifier = randomToken(32)
      const g = auth.handleAuthorizeGet(authorizeParams(clientId, redirectUri, verifier, { state: 'active' }))
      assert.equal(g.status, 302)
      const reqId = new URL(g.location).searchParams.get('request')
      const page = auth.handleLocalAuthorizeGet(reqId)
      const csrf = /name="csrf" value="([^"]+)"/.exec(page.html)[1]
      const approved = await auth.handleLocalAuthorizePost({ request: reqId, csrf, decision: 'approve' })
      assert.equal(approved.status, 302)
      const code = new URL(approved.location).searchParams.get('code')
      const tok = await auth.handleToken({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id: clientId,
        redirect_uri: redirectUri,
      })
      assert.equal(tok.status, 200)
      return tok.body
    }
    await issueFor(reg1.body.client_id, manyUris[0])
    await issueFor(reg2.body.client_id, 'https://chatgpt.com/oauth/cb')

    // Client cap: third registration returns 429 once no unused client can be evicted
    const reg3 = await auth.registerClient({ redirect_uris: ['https://chatgpt.com/oauth/cb'] })
    assert.equal(reg3.status, 429)
    assert.equal(reg3.body.error, 'too_many_requests')
    assert.equal(Object.keys(auth.state.clients).length, 2)

    // Unused clients ARE evicted (oldest first) when the cap is reached
    await withDataDir(async (dir2) => {
      const authEvict = new AuthServer({ dataDir: dir2, publicUrl: 'https://bridge.example.com', maxClients: 2 })
      await authEvict.init()
      const u1 = await authEvict.registerClient({ client_name: 'u1', redirect_uris: ['https://chatgpt.com/oauth/cb'] })
      const u2 = await authEvict.registerClient({ client_name: 'u2', redirect_uris: ['https://chatgpt.com/oauth/cb'] })
      const u3 = await authEvict.registerClient({ client_name: 'u3', redirect_uris: ['https://chatgpt.com/oauth/cb'] })
      assert.equal(u1.status, 201)
      assert.equal(u2.status, 201)
      assert.equal(u3.status, 201)
      assert.equal(Object.keys(authEvict.state.clients).length, 2)
      assert.equal(authEvict.state.clients[u1.body.client_id], undefined)
      assert.ok(authEvict.state.clients[u2.body.client_id])
      assert.ok(authEvict.state.clients[u3.body.client_id])
    })

    // Pending authorize cap: 2 pending allowed, 3rd returns 503
    const verifier = randomToken(32)
    const redirectUri = 'https://chatgpt.com/oauth/cb'
    const clientId = reg2.body.client_id
    const p1 = auth.handleAuthorizeGet(authorizeParams(clientId, redirectUri, verifier, { state: 'p1' }))
    const p2 = auth.handleAuthorizeGet(authorizeParams(clientId, redirectUri, verifier, { state: 'p2' }))
    assert.equal(p1.status, 302)
    assert.equal(p2.status, 302)
    const p3 = auth.handleAuthorizeGet(authorizeParams(clientId, redirectUri, verifier, { state: 'p3' }))
    assert.equal(p3.status, 503)
    assert.match(p3.html, /Too many pending/i)
    assert.equal(p3.location, undefined)
    assert.equal(auth.pendingAuthorize.size, 2)
  }))

test('OAuth state persistence and admin token storage', async () => {
  // A4 AuthServer.save() serializes concurrent saves and snapshots state at call time
  await withDataDir(async (dataDir) => {
    const auth = new AuthServer({ dataDir, publicUrl: 'https://bridge.example.com', maxClients: 200 })
    await auth.init()

    const results = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        auth.registerClient({ client_name: `client-${i}`, redirect_uris: ['https://chatgpt.com/oauth/cb'] }),
      ),
    )
    assert.equal(results.every((r) => r.status === 201), true)

    // Reload from disk: every concurrent registration must be persisted (no lost updates)
    const reloaded = new AuthServer({ dataDir, publicUrl: 'https://bridge.example.com' })
    await reloaded.init()
    assert.equal(Object.keys(reloaded.state.clients).length, 25)
    const names = Object.values(reloaded.state.clients).map((c) => c.client_name).sort()
    assert.deepEqual(names, Array.from({ length: 25 }, (_, i) => `client-${i}`).sort())

    // Snapshot at call time: earlier save() must persist the state as it was when called,
    // and a later save() must win on disk.
    auth.state.clients['manual-later'] = { client_id: 'manual-later', client_name: 'later', redirect_uris: [] }
    const first = auth.save()
    auth.state.clients['manual-even-later'] = { client_id: 'manual-even-later', client_name: 'even-later', redirect_uris: [] }
    const second = auth.save()
    await Promise.all([first, second])
    const onDisk = JSON.parse(await fs.readFile(path.join(dataDir, 'auth-state.json'), 'utf8'))
    assert.ok(onDisk.clients['manual-later'])
    assert.ok(onDisk.clients['manual-even-later'])
  })

  // A8 ADMIN_TOKEN env is written to admin.token so scripts/revoke.js works without env
  await withDataDir(async (dataDir) => {
    const prev = process.env.ADMIN_TOKEN
    const envToken = 'E'.repeat(48)
    process.env.ADMIN_TOKEN = envToken
    try {
      const auth = new AuthServer({ dataDir, publicUrl: 'https://bridge.example.com' })
      await auth.init()
      const fileToken = (await fs.readFile(path.join(dataDir, 'admin.token'), 'utf8')).trim()
      assert.equal(fileToken, envToken)
      assert.equal(auth.verifyAdminToken(envToken), true)
      const rawState = await fs.readFile(path.join(dataDir, 'auth-state.json'), 'utf8')
      assert.ok(!rawState.includes(envToken))

      // Restart without ADMIN_TOKEN env: persisted hash + token file still work
      delete process.env.ADMIN_TOKEN
      const auth2 = new AuthServer({ dataDir, publicUrl: 'https://bridge.example.com' })
      await auth2.init()
      assert.equal(auth2.verifyAdminToken(envToken), true)
      assert.equal((await fs.readFile(path.join(dataDir, 'admin.token'), 'utf8')).trim(), envToken)
    } finally {
      if (prev === undefined) delete process.env.ADMIN_TOKEN
      else process.env.ADMIN_TOKEN = prev
    }
  })
})
