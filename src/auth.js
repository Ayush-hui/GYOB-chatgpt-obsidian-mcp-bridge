import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  ensureDir,
  escapeHtml,
  normalizePublicUrl,
  randomToken,
  safeEqual,
  sha256Base64Url,
  sha256Hex,
  writeSecureFile,
} from './config.js'

export const AUTH_CODE_TTL_MS = 5 * 60 * 1000 // 5 minutes
export const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000 // 1 hour
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30 days
export const PENDING_AUTH_TTL_MS = 10 * 60 * 1000 // 10 minutes
export const SUPPORTED_SCOPES = ['vault']
export const MAX_CLIENTS = 100
export const MAX_REDIRECT_URIS = 10
export const MAX_PENDING_AUTHORIZE = 200

export function isAllowedRedirectUri(raw) {
  let u
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  if (u.hash) return false
  // Reject any URL userinfo (https://user:pass@host/...) or an empty "@" authority prefix.
  if (u.username || u.password) return false
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(raw)) return false

  if (u.protocol === 'http:') {
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost'
  }
  if (u.protocol !== 'https:') return false

  const host = u.hostname.toLowerCase()
  if (host === 'chatgpt.com') {
    return (
      u.pathname === '/connector_platform_oauth_redirect' ||
      u.pathname.startsWith('/connector/oauth/') ||
      u.pathname.startsWith('/oauth/')
    )
  }
  if (host.endsWith('.chatgpt.com')) return true
  if (host === 'platform.openai.com') return true
  if (host.endsWith('.openai.com')) return true
  return false
}

function emptyState(adminTokenHash) {
  return {
    version: 1,
    adminTokenHash,
    clients: {},
    codes: {},
    accessTokens: {},
    refreshTokens: {},
  }
}

export class AuthServer {
  constructor({ dataDir, publicUrl = null, staticToken = null, localFallbackUrl = 'http://127.0.0.1:8765', maxClients = MAX_CLIENTS, maxPendingAuthorize = MAX_PENDING_AUTHORIZE } = {}) {
    if (!dataDir) throw new Error('AuthServer requires dataDir')
    this.dataDir = dataDir
    this.statePath = path.join(dataDir, 'auth-state.json')
    this.adminTokenPath = path.join(dataDir, 'admin.token')
    this._publicUrl = publicUrl ? normalizePublicUrl(publicUrl) : null
    this.localUrl = normalizePublicUrl(localFallbackUrl)
    this.localFallbackUrl = this.localUrl
    this.staticToken = staticToken && staticToken.length >= 32 ? staticToken : null
    this.maxClients = maxClients
    this.maxPendingAuthorize = maxPendingAuthorize
    this.state = null
    this.pendingAuthorize = new Map() // requestId -> pending record (includes csrf)
    this._saveQueue = Promise.resolve()
  }

  get publicUrl() {
    return this._publicUrl || this.localFallbackUrl
  }

  setPublicUrl(url) {
    this._publicUrl = url ? normalizePublicUrl(url) : null
  }

  setLocalUrl(url) {
    this.localUrl = normalizePublicUrl(url)
    this.localFallbackUrl = this.localUrl
  }

  get issuer() {
    return this.publicUrl
  }

  get mcpResourceUrl() {
    return `${this.publicUrl}/mcp`
  }

  // Advertise /mcp variant so metadata.resource === <publicUrl>/mcp
  get resourceMetadataUrl() {
    return `${this.publicUrl}/.well-known/oauth-protected-resource/mcp`
  }

  getLocalAuthorizeUrl(requestId) {
    const base = (this.localFallbackUrl || this.localUrl || '').replace(/\/+$/, '')
    return `${base}/oauth/authorize?request=${encodeURIComponent(requestId)}`
  }

  async init() {
    await ensureDir(this.dataDir, 0o700)
    let loaded = null
    try {
      const raw = await fs.readFile(this.statePath, 'utf8')
      loaded = JSON.parse(raw)
    } catch (err) {
      if (err.code !== 'ENOENT') throw err
    }

    if (loaded && loaded.version === 1 && loaded.adminTokenHash) {
      this.state = loaded
    } else {
      const adminToken = process.env.ADMIN_TOKEN && process.env.ADMIN_TOKEN.length >= 32
        ? process.env.ADMIN_TOKEN
        : randomToken(32)
      this.state = emptyState(sha256Hex(adminToken))
      await this.save()
      await writeSecureFile(this.adminTokenPath, adminToken + '\n', 0o600)
    }

    if (process.env.ADMIN_TOKEN && process.env.ADMIN_TOKEN.length >= 32) {
      this.state.adminTokenHash = sha256Hex(process.env.ADMIN_TOKEN)
      await this.save()
      await writeSecureFile(this.adminTokenPath, process.env.ADMIN_TOKEN + '\n', 0o600)
    }
    this.#prune()
  }

  /**
   * Serialized save(): snapshots state JSON synchronously at call time and
   * queues disk writes in order so concurrent calls never overwrite newer state.
   */
  save() {
    this.#prune()
    const snapshot = JSON.stringify(this.state, null, 2)
    const next = this._saveQueue
      .catch(() => {})
      .then(() => writeSecureFile(this.statePath, snapshot, 0o600))
    this._saveQueue = next
    return next
  }

  #prune(now = Date.now()) {
    if (!this.state) return
    for (const [k, v] of Object.entries(this.state.codes)) {
      if (v.expiresAt <= now || v.used) delete this.state.codes[k]
    }
    for (const [k, v] of Object.entries(this.state.accessTokens)) {
      if (v.expiresAt <= now || v.revoked) delete this.state.accessTokens[k]
    }
    for (const [k, v] of Object.entries(this.state.refreshTokens)) {
      if (v.expiresAt <= now) delete this.state.refreshTokens[k]
    }
    for (const [k, v] of this.pendingAuthorize) {
      if (v.expiresAt <= now) this.pendingAuthorize.delete(k)
    }
  }

  #evictUnusedClients() {
    const activeIds = new Set()
    for (const c of Object.values(this.state.codes)) activeIds.add(c.clientId)
    for (const t of Object.values(this.state.accessTokens)) {
      if (!t.revoked) activeIds.add(t.clientId)
    }
    for (const r of Object.values(this.state.refreshTokens)) {
      if (!r.revoked && !r.rotated) activeIds.add(r.clientId)
    }
    const candidates = Object.values(this.state.clients)
      .filter((c) => !activeIds.has(c.client_id))
      .sort((a, b) => (a.client_id_issued_at || 0) - (b.client_id_issued_at || 0))
    for (const c of candidates) {
      if (Object.keys(this.state.clients).length < this.maxClients) break
      delete this.state.clients[c.client_id]
    }
  }

  getPersistedOtherPublicUrls() {
    this.#prune()
    const cur = this.publicUrl.toLowerCase()
    const curMcp = `${cur}/mcp`
    const others = new Set()
    const check = (res) => {
      if (!res || typeof res !== 'string') return
      const norm = res.toLowerCase().replace(/\/+$/, '')
      if (norm !== cur && norm !== curMcp) {
        try {
          others.add(new URL(res).origin)
        } catch {
          others.add(res)
        }
      }
    }
    for (const t of Object.values(this.state.accessTokens)) {
      if (!t.revoked && t.expiresAt > Date.now()) check(t.resource)
    }
    for (const r of Object.values(this.state.refreshTokens)) {
      if (!r.revoked && !r.rotated && r.expiresAt > Date.now()) check(r.resource)
    }
    return [...others].sort()
  }

  getStats() {
    this.#prune()
    const now = Date.now()
    const activeAccess = Object.values(this.state.accessTokens).filter((t) => !t.revoked && t.expiresAt > now).length
    const activeRefresh = Object.values(this.state.refreshTokens).filter((t) => !t.revoked && !t.rotated && t.expiresAt > now).length
    return {
      clients: Object.keys(this.state.clients).length,
      activeAccessTokens: activeAccess,
      activeRefreshTokens: activeRefresh,
      pendingAuthorize: this.pendingAuthorize.size,
      staticTokenEnabled: Boolean(this.staticToken),
    }
  }

  getProtectedResourceMetadata(pathSuffix = '') {
    const resource = pathSuffix === '/mcp' ? `${this.publicUrl}/mcp` : this.publicUrl
    return {
      resource,
      authorization_servers: [this.issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: [...SUPPORTED_SCOPES],
    }
  }

  getAuthorizationServerMetadata() {
    return {
      issuer: this.issuer,
      authorization_endpoint: `${this.publicUrl}/authorize`,
      token_endpoint: `${this.publicUrl}/token`,
      registration_endpoint: `${this.publicUrl}/register`,
      revocation_endpoint: `${this.publicUrl}/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [...SUPPORTED_SCOPES],
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: false,
    }
  }

  wwwAuthenticateHeader({ error, description } = {}) {
    const parts = [`resource_metadata="${this.resourceMetadataUrl}"`, `scope="vault"`]
    if (error) parts.push(`error="${error}"`)
    if (description) parts.push(`error_description="${String(description).replace(/"/g, "'")}"`)
    return `Bearer ${parts.join(', ')}`
  }

  #resourcesEquivalent(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false
    const aNorm = a.toLowerCase()
    const bNorm = b.toLowerCase()
    if (aNorm === bNorm) return true
    const allowedRoot = this.publicUrl.toLowerCase()
    const allowedMcp = `${allowedRoot}/mcp`
    return (aNorm === allowedRoot || aNorm === allowedMcp) && (bNorm === allowedRoot || bNorm === allowedMcp)
  }

  validateResourceParam(raw) {
    if (raw === undefined || raw === null || raw === '') {
      return { ok: true, resource: this.publicUrl }
    }
    if (typeof raw !== 'string') {
      return { ok: false, error: 'invalid_target', description: 'Invalid resource parameter' }
    }
    let normalized
    try {
      normalized = normalizePublicUrl(raw)
    } catch {
      return { ok: false, error: 'invalid_target', description: 'Malformed resource URL' }
    }
    const allowedRoot = this.publicUrl.toLowerCase()
    const allowedMcp = `${this.publicUrl}/mcp`.toLowerCase()
    const normLower = normalized.toLowerCase()
    if (normLower === allowedRoot) return { ok: true, resource: this.publicUrl }
    if (normLower === allowedMcp) return { ok: true, resource: `${this.publicUrl}/mcp` }
    return {
      ok: false,
      error: 'invalid_target',
      description: `Resource mismatch: expected ${this.publicUrl} or ${this.publicUrl}/mcp`,
    }
  }

  async registerClient(body) {
    this.#prune()
    if (!body || typeof body !== 'object') {
      return { status: 400, body: { error: 'invalid_client_metadata', error_description: 'JSON body required' } }
    }
    const redirectUris = body.redirect_uris
    if (!Array.isArray(redirectUris) || redirectUris.length === 0) {
      return { status: 400, body: { error: 'invalid_redirect_uri', error_description: 'redirect_uris must be a non-empty array' } }
    }
    if (redirectUris.length > MAX_REDIRECT_URIS) {
      return {
        status: 400,
        body: { error: 'invalid_redirect_uri', error_description: `At most ${MAX_REDIRECT_URIS} redirect_uris allowed` },
      }
    }
    const normalizedUris = []
    for (const uri of redirectUris) {
      if (typeof uri !== 'string' || !isAllowedRedirectUri(uri)) {
        return {
          status: 400,
          body: {
            error: 'invalid_redirect_uri',
            error_description: 'Redirect URI is not in the allowed ChatGPT/OpenAI/loopback allowlist',
          },
        }
      }
      normalizedUris.push(uri)
    }

    const authMethod = body.token_endpoint_auth_method || 'none'
    if (authMethod !== 'none') {
      return {
        status: 400,
        body: {
          error: 'invalid_client_metadata',
          error_description: 'Only public clients with token_endpoint_auth_method="none" are supported',
        },
      }
    }

    if (Object.keys(this.state.clients).length >= this.maxClients) {
      this.#evictUnusedClients()
    }
    if (Object.keys(this.state.clients).length >= this.maxClients) {
      return {
        status: 429,
        body: { error: 'too_many_requests', error_description: 'Maximum number of registered clients reached' },
      }
    }

    const clientId = `ob_${crypto.randomUUID()}`
    const nowSec = Math.floor(Date.now() / 1000)
    const clientName = typeof body.client_name === 'string' && body.client_name.trim()
      ? body.client_name.trim().slice(0, 120)
      : 'MCP Client'

    const grantTypes = Array.isArray(body.grant_types) && body.grant_types.length
      ? body.grant_types.filter((g) => g === 'authorization_code' || g === 'refresh_token')
      : ['authorization_code', 'refresh_token']
    if (!grantTypes.includes('authorization_code')) grantTypes.unshift('authorization_code')

    const client = {
      client_id: clientId,
      client_id_issued_at: nowSec,
      client_name: clientName,
      redirect_uris: normalizedUris,
      grant_types: grantTypes,
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'vault',
    }
    this.state.clients[clientId] = client
    await this.save()
    return { status: 201, body: client }
  }

  #buildRedirect(redirectUri, params) {
    const u = new URL(redirectUri)
    // RFC 9207: ALWAYS include exact issuer parameter on success and error redirects
    u.searchParams.set('iss', this.issuer)
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') {
        u.searchParams.set(k, v)
      }
    }
    return u.toString()
  }

  /**
   * Public GET /authorize: validates request, creates an unguessable pending requestId,
   * and ALWAYS 302-redirects to the local loopback-only /oauth/authorize?request=<id> page
   * (using the actual local scheme/host/port for this server instance).
   * NEVER renders an approve form and NEVER issues an authorization code directly.
   */
  handleAuthorizeGet(searchParams) {
    this.#prune()
    const clientId = searchParams.get('client_id') || ''
    const redirectUri = searchParams.get('redirect_uri') || ''
    const responseType = searchParams.get('response_type') || ''
    const codeChallenge = searchParams.get('code_challenge') || ''
    const codeChallengeMethod = searchParams.get('code_challenge_method') || ''
    const state = searchParams.get('state') || ''
    const scope = (searchParams.get('scope') || 'vault').trim()
    const rawResource = searchParams.get('resource')

    const client = this.state.clients[clientId]
    if (!client) {
      return { status: 400, html: this.#errorHtml('Unknown client_id', 'Register this client via POST /register before authorizing.') }
    }
    if (!redirectUri || !client.redirect_uris.includes(redirectUri) || !isAllowedRedirectUri(redirectUri)) {
      return { status: 400, html: this.#errorHtml('Invalid redirect_uri', 'The redirect URI does not match this registered client.') }
    }

    const redirectError = (error, description) => ({
      status: 302,
      location: this.#buildRedirect(redirectUri, {
        error,
        error_description: description,
        state,
      }),
    })

    if (responseType !== 'code') {
      return redirectError('unsupported_response_type', 'Only response_type=code is supported')
    }
    if (!codeChallenge || codeChallenge.length < 43 || codeChallenge.length > 128 || !/^[A-Za-z0-9\-_]+$/.test(codeChallenge)) {
      return redirectError('invalid_request', 'Valid PKCE code_challenge is required')
    }
    if (codeChallengeMethod !== 'S256') {
      return redirectError('invalid_request', 'PKCE code_challenge_method=S256 is required')
    }

    const requestedScopes = scope.split(/\s+/).filter(Boolean)
    const unsupported = requestedScopes.filter((s) => !SUPPORTED_SCOPES.includes(s))
    if (unsupported.length > 0) {
      return redirectError('invalid_scope', `Unsupported scope: ${unsupported.join(' ')}`)
    }
    const grantedScope = requestedScopes.length ? requestedScopes.join(' ') : 'vault'

    const resCheck = this.validateResourceParam(rawResource === null ? undefined : rawResource)
    if (!resCheck.ok) {
      return redirectError(resCheck.error, resCheck.description)
    }

    if (this.pendingAuthorize.size >= this.maxPendingAuthorize) {
      return { status: 503, html: this.#errorHtml('Too many pending requests', 'Too many pending OAuth authorization requests. Try again shortly.') }
    }

    const requestId = randomToken(32)
    const csrf = randomToken(24)
    this.pendingAuthorize.set(requestId, {
      requestId,
      csrf,
      clientId,
      clientName: client.client_name,
      redirectUri,
      codeChallenge,
      state,
      scope: grantedScope,
      resource: resCheck.resource,
      createdAt: Date.now(),
      expiresAt: Date.now() + PENDING_AUTH_TTL_MS,
      used: false,
    })

    return {
      status: 302,
      requestId,
      location: this.getLocalAuthorizeUrl(requestId),
    }
  }

  /**
   * Local-only GET /oauth/authorize?request=<requestId>
   * Renders the consent page ONLY on loopback (enforced by admin handler).
   */
  handleLocalAuthorizeGet(requestId) {
    if (!requestId || typeof requestId !== 'string') {
      return { status: 400, html: this.#errorHtml('Missing request', 'Missing OAuth authorization request parameter.') }
    }
    // Check the specific request BEFORE pruning so an expired request gets an explicit 410.
    const pending = this.pendingAuthorize.get(requestId)
    if (!pending) {
      this.#prune()
      return { status: 404, html: this.#errorHtml('Request not found', 'This OAuth authorization request does not exist or has expired.') }
    }
    if (pending.used) {
      return { status: 409, html: this.#errorHtml('Already processed', 'This OAuth authorization request has already been approved or denied.') }
    }
    if (pending.expiresAt <= Date.now()) {
      this.pendingAuthorize.delete(requestId)
      this.#prune()
      return { status: 410, html: this.#errorHtml('Request expired', 'This OAuth authorization request has expired. Start connecting again from ChatGPT.') }
    }
    this.#prune()
    // Exact registered redirect origin for the consent page CSP form-action allowlist.
    // Only http(s) origins are returned; anything else yields null (falls back to 'self').
    let redirectOrigin = null
    try {
      const ru = new URL(pending.redirectUri)
      if ((ru.protocol === 'https:' || ru.protocol === 'http:') && !ru.username && !ru.password) {
        redirectOrigin = ru.origin
      }
    } catch {}
    return {
      status: 200,
      redirectOrigin,
      html: this.#consentHtml({
        requestId,
        csrf: pending.csrf,
        clientName: pending.clientName,
        clientId: pending.clientId,
        redirectOrigin: redirectOrigin || '',
        scope: pending.scope,
        resource: pending.resource,
        expiresAt: pending.expiresAt,
      }),
    }
  }

  /**
   * Local-only POST /oauth/authorize
   * Only a local loopback click with valid CSRF issues a code and 302s back to the registered redirect URI.
   */
  async handleLocalAuthorizePost(params) {
    const requestId = String(params.request || '')
    const csrf = String(params.csrf || '')
    const decision = String(params.decision || '')

    if (!requestId) {
      return { status: 400, html: this.#errorHtml('Missing request', 'Missing OAuth authorization request ID.') }
    }
    // Check the specific request BEFORE pruning so an expired request gets an explicit 410.
    const pending = this.pendingAuthorize.get(requestId)
    if (!pending) {
      this.#prune()
      return { status: 404, html: this.#errorHtml('Request not found', 'This OAuth authorization request does not exist or has expired.') }
    }
    if (pending.used) {
      return { status: 409, html: this.#errorHtml('Already processed', 'This OAuth authorization request has already been processed.') }
    }
    if (pending.expiresAt <= Date.now()) {
      this.pendingAuthorize.delete(requestId)
      this.#prune()
      return { status: 410, html: this.#errorHtml('Request expired', 'This OAuth authorization request has expired.') }
    }
    this.#prune()
    if (!safeEqual(csrf, pending.csrf)) {
      return { status: 403, html: this.#errorHtml('Invalid CSRF token', 'Missing or invalid CSRF token. Reload the page and try again.') }
    }
    if (decision !== 'approve' && decision !== 'deny') {
      return { status: 400, html: this.#errorHtml('Invalid decision', 'Decision must be either approve or deny.') }
    }

    // Consume immediately (single-use)
    pending.used = true
    this.pendingAuthorize.delete(requestId)

    if (decision !== 'approve') {
      return {
        status: 302,
        location: this.#buildRedirect(pending.redirectUri, {
          error: 'access_denied',
          error_description: 'The user denied the authorization request.',
          state: pending.state,
        }),
      }
    }

    const code = randomToken(32)
    this.state.codes[sha256Hex(code)] = {
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      scope: pending.scope,
      resource: pending.resource,
      expiresAt: Date.now() + AUTH_CODE_TTL_MS,
      used: false,
    }
    await this.save()

    return {
      status: 302,
      location: this.#buildRedirect(pending.redirectUri, {
        code,
        state: pending.state,
      }),
    }
  }

  async handleToken(params) {
    this.#prune()
    const grantType = String(params.grant_type || '')

    if (grantType === 'authorization_code') {
      const code = String(params.code || '')
      const verifier = String(params.code_verifier || '')
      const redirectUri = String(params.redirect_uri || '')
      const clientId = String(params.client_id || '')
      const rawResource = params.resource

      if (!code || !verifier || !clientId || !redirectUri) {
        return {
          status: 400,
          body: { error: 'invalid_request', error_description: 'code, code_verifier, client_id, and redirect_uri are required' },
        }
      }
      if (verifier.length < 43 || verifier.length > 128 || !/^[A-Za-z0-9\-._~]+$/.test(verifier)) {
        return { status: 400, body: { error: 'invalid_grant', error_description: 'Invalid PKCE code_verifier format' } }
      }

      const codeHash = sha256Hex(code)
      const record = this.state.codes[codeHash]
      if (!record || record.used || record.expiresAt <= Date.now()) {
        return { status: 400, body: { error: 'invalid_grant', error_description: 'Authorization code is invalid, expired, or already used' } }
      }
      if (record.clientId !== clientId) {
        return { status: 400, body: { error: 'invalid_grant', error_description: 'client_id mismatch' } }
      }
      if (record.redirectUri !== redirectUri) {
        return { status: 400, body: { error: 'invalid_grant', error_description: 'redirect_uri mismatch' } }
      }

      const computedChallenge = sha256Base64Url(verifier)
      if (!safeEqual(computedChallenge, record.codeChallenge)) {
        return { status: 400, body: { error: 'invalid_grant', error_description: 'PKCE code_verifier does not match code_challenge' } }
      }

      if (rawResource !== undefined && rawResource !== null && rawResource !== '') {
        const resCheck = this.validateResourceParam(String(rawResource))
        if (!resCheck.ok || !this.#resourcesEquivalent(resCheck.resource, record.resource)) {
          return { status: 400, body: { error: 'invalid_target', error_description: 'Token resource does not match authorized resource' } }
        }
      }

      record.used = true
      delete this.state.codes[codeHash]

      const familyId = crypto.randomUUID()
      const tokens = this.#issueTokenPair({
        clientId: record.clientId,
        scope: record.scope,
        resource: record.resource,
        familyId,
      })
      await this.save()
      return { status: 200, body: tokens }
    }

    if (grantType === 'refresh_token') {
      const refreshToken = String(params.refresh_token || '')
      const clientId = String(params.client_id || '')
      const rawResource = params.resource

      if (!refreshToken) {
        return { status: 400, body: { error: 'invalid_request', error_description: 'refresh_token is required' } }
      }

      const rtHash = sha256Hex(refreshToken)
      const record = this.state.refreshTokens[rtHash]
      if (!record || record.expiresAt <= Date.now()) {
        return { status: 400, body: { error: 'invalid_grant', error_description: 'Refresh token is invalid or expired' } }
      }

      if (record.rotated || record.revoked) {
        this.#revokeFamily(record.familyId)
        await this.save()
        return { status: 400, body: { error: 'invalid_grant', error_description: 'Refresh token has already been rotated or revoked' } }
      }
      if (clientId && record.clientId !== clientId) {
        return { status: 400, body: { error: 'invalid_grant', error_description: 'client_id mismatch' } }
      }
      if (rawResource !== undefined && rawResource !== null && rawResource !== '') {
        const resCheck = this.validateResourceParam(String(rawResource))
        if (!resCheck.ok || !this.#resourcesEquivalent(resCheck.resource, record.resource)) {
          return { status: 400, body: { error: 'invalid_target', error_description: 'Refresh resource does not match token resource' } }
        }
      }

      record.rotated = true
      record.revoked = true
      const tokens = this.#issueTokenPair({
        clientId: record.clientId,
        scope: record.scope,
        resource: record.resource,
        familyId: record.familyId,
      })
      await this.save()
      return { status: 200, body: tokens }
    }

    return { status: 400, body: { error: 'unsupported_grant_type', error_description: 'Supported grant types: authorization_code, refresh_token' } }
  }

  #issueTokenPair({ clientId, scope, resource, familyId }) {
    const now = Date.now()
    const accessToken = randomToken(32)
    const refreshToken = randomToken(32)

    this.state.accessTokens[sha256Hex(accessToken)] = {
      clientId,
      scope,
      resource,
      familyId,
      expiresAt: now + ACCESS_TOKEN_TTL_MS,
      revoked: false,
    }
    this.state.refreshTokens[sha256Hex(refreshToken)] = {
      clientId,
      scope,
      resource,
      familyId,
      expiresAt: now + REFRESH_TOKEN_TTL_MS,
      revoked: false,
      rotated: false,
    }

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
      refresh_token: refreshToken,
      scope,
      resource,
    }
  }

  #revokeFamily(familyId) {
    if (!familyId) return
    for (const v of Object.values(this.state.accessTokens)) {
      if (v.familyId === familyId) v.revoked = true
    }
    for (const v of Object.values(this.state.refreshTokens)) {
      if (v.familyId === familyId) v.revoked = true
    }
  }

  async handleRevoke(params) {
    const token = String(params.token || '')
    if (!token) return { status: 200, body: { revoked: true } }
    const hash = sha256Hex(token)
    let changed = false
    if (this.state.accessTokens[hash]) {
      this.state.accessTokens[hash].revoked = true
      changed = true
    }
    if (this.state.refreshTokens[hash]) {
      const fam = this.state.refreshTokens[hash].familyId
      this.state.refreshTokens[hash].revoked = true
      this.#revokeFamily(fam)
      changed = true
    }
    if (changed) await this.save()
    return { status: 200, body: { revoked: true } }
  }

  verifyBearer(authHeader) {
    if (typeof authHeader !== 'string') return { ok: false, reason: 'missing_token' }
    const m = /^Bearer\s+(\S+)$/i.exec(authHeader.trim())
    if (!m) return { ok: false, reason: 'missing_token' }
    const supplied = m[1]

    if (this.staticToken && safeEqual(supplied, this.staticToken)) {
      return { ok: true, type: 'static', scope: 'vault', resource: this.publicUrl }
    }

    const hash = sha256Hex(supplied)
    const rec = this.state.accessTokens[hash]
    if (!rec) return { ok: false, reason: 'invalid_token' }
    if (rec.revoked) return { ok: false, reason: 'token_revoked' }
    if (rec.expiresAt <= Date.now()) return { ok: false, reason: 'token_expired' }

    const okRes =
      !rec.resource ||
      rec.resource.toLowerCase() === this.publicUrl.toLowerCase() ||
      rec.resource.toLowerCase() === `${this.publicUrl}/mcp`.toLowerCase()
    if (!okRes) return { ok: false, reason: 'audience_mismatch' }

    return { ok: true, type: 'oauth', clientId: rec.clientId, scope: rec.scope, resource: rec.resource }
  }

  verifyAdminToken(token) {
    if (!token || typeof token !== 'string') return false
    return safeEqual(sha256Hex(token.trim()), this.state.adminTokenHash)
  }

  async revokeAll({ includeClients = false } = {}) {
    const counts = {
      codes: Object.keys(this.state.codes).length,
      accessTokens: Object.keys(this.state.accessTokens).length,
      refreshTokens: Object.keys(this.state.refreshTokens).length,
      clients: includeClients ? Object.keys(this.state.clients).length : 0,
    }
    this.state.codes = {}
    this.state.accessTokens = {}
    this.state.refreshTokens = {}
    if (includeClients) this.state.clients = {}
    this.pendingAuthorize.clear()
    await this.save()
    return counts
  }

  #consentHtml({ requestId, csrf, clientName, clientId, redirectOrigin, scope, resource, expiresAt }) {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize Obsidian Bridge (Local)</title>
<style>
  body { margin:0; font-family: system-ui, -apple-system, sans-serif; background:#0f1115; color:#e6e8ec; display:flex; min-height:100vh; align-items:center; justify-content:center; padding:24px; }
  .card { width:100%; max-width:500px; background:#171a21; border:1px solid #2b303c; border-radius:12px; padding:28px; box-shadow:0 12px 32px rgba(0,0,0,.4); }
  h1 { margin:0 0 8px; font-size:20px; }
  .sub { color:#9aa4b2; font-size:14px; margin:0 0 20px; line-height:1.5; }
  .meta { background:#11141a; border:1px solid #232833; border-radius:8px; padding:14px; font-size:13px; margin-bottom:20px; }
  .row { display:flex; justify-content:space-between; gap:12px; padding:5px 0; border-bottom:1px solid #1d222c; }
  .row:last-child { border-bottom:none; }
  .k { color:#8a94a6; }
  .v { color:#f0f3f7; font-family: ui-monospace, monospace; word-break:break-all; text-align:right; }
  .note { background:#1c2430; border-left:3px solid #60a5fa; padding:12px 14px; border-radius:6px; font-size:13px; line-height:1.45; margin-bottom:22px; color:#c9d6e5; }
  .actions { display:flex; gap:12px; }
  button { flex:1; padding:11px 16px; border:none; border-radius:8px; font-size:14px; font-weight:600; cursor:pointer; }
  .approve { background:#2563eb; color:#fff; }
  .approve:hover { background:#1d4ed8; }
  .deny { background:#272c38; color:#e6e8ec; border:1px solid #394050; }
  .deny:hover { background:#323949; }
</style>
</head>
<body>
  <main class="card">
    <h1>Connect to Obsidian Bridge</h1>
    <p class="sub">Local confirmation required. Only approve this if you just clicked Connect in ChatGPT.</p>
    <div class="meta">
      <div class="row"><span class="k">Client</span><span class="v">${escapeHtml(clientName)}</span></div>
      <div class="row"><span class="k">Client ID</span><span class="v">${escapeHtml(clientId)}</span></div>
      <div class="row"><span class="k">Redirect Origin</span><span class="v">${escapeHtml(redirectOrigin)}</span></div>
      <div class="row"><span class="k">Scope</span><span class="v">${escapeHtml(scope)}</span></div>
      <div class="row"><span class="k">Resource</span><span class="v">${escapeHtml(resource)}</span></div>
      <div class="row"><span class="k">Expires</span><span class="v">${escapeHtml(new Date(expiresAt).toLocaleTimeString())}</span></div>
    </div>
    <div class="note">
      <strong>This client can read and change your vault, including deleting notes and folders.</strong> Authenticated writes run immediately without a local confirmation. Only authorize a client you trust.
    </div>
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="request" value="${escapeHtml(requestId)}">
      <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
      <div class="actions">
        <button class="deny" type="submit" name="decision" value="deny">Deny</button>
        <button class="approve" type="submit" name="decision" value="approve">Authorize</button>
      </div>
    </form>
  </main>
</body>
</html>`
  }

  #errorHtml(title, detail) {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body { margin:0; font-family: system-ui, -apple-system, sans-serif; background:#0f1115; color:#e6e8ec; display:flex; min-height:100vh; align-items:center; justify-content:center; padding:24px; }
  .card { max-width:460px; background:#171a21; border:1px solid #4c2329; border-radius:12px; padding:28px; }
  h1 { margin:0 0 8px; font-size:20px; color:#f87171; }
  p { margin:0; color:#b8c0cc; font-size:14px; line-height:1.5; }
</style>
</head>
<body><main class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p></main></body>
</html>`
  }
}
