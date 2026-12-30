import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { formatToolResult, start } from '../src/server.js'
import { Vault, extractMetadata } from '../src/vault.js'
import { ImageInbox, sanitizeImageName } from '../src/inbox.js'
import { buildLinkIndex, parseLinks, rewriteLinks } from '../src/links.js'
import { isAllowedRedirectUri } from '../src/auth.js'
import {
  extractClientIp,
  extractQuickTunnelUrl,
  normalizePublicUrl,
  randomToken,
  sha256Base64Url,
  TRY_CLOUDFLARE_RE,
} from '../src/config.js'
import { buildCsp } from '../src/admin.js'

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII='
const TINY_PNG = Buffer.from(TINY_PNG_B64, 'base64')
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01])

async function withServer(fn, opts = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-reg-vault-'))
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-reg-data-'))
  const token = 'r'.repeat(40)
  const server = await start({
    root,
    token,
    port: 0,
    dataDir,
    approvalTtlMs: 60_000,
    ...opts,
  })
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  try {
    await fn({ server, baseUrl, root, dataDir, token })
  } finally {
    await new Promise((resolve) => server.close(resolve))
    await fs.rm(root, { recursive: true, force: true })
    await fs.rm(dataDir, { recursive: true, force: true })
  }
}

async function withVault(fn, vaultOptions = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-reg-v-'))
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-reg-d-'))
  try {
    const v = new Vault(root, { dataDir, ...vaultOptions })
    await v.init()
    await fn(v, root, dataDir)
  } finally {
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

async function startOAuth(baseUrl, { redirectUri, state = 's', extra = {} }) {
  const reg = await (
    await fetch(`${baseUrl}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Regression Client', redirect_uris: [redirectUri] }),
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

async function walkAllFiles(dir, base = dir, out = []) {
  const entries = await fs.readdir(dir, { withFileTypes: true })
  for (const e of entries) {
    const full = path.join(dir, e.name)
    const rel = path.relative(base, full).split(path.sep).join('/')
    if (e.isDirectory()) {
      out.push(`${rel}/`)
      await walkAllFiles(full, base, out)
    } else {
      out.push(rel)
    }
  }
  return out.sort()
}

function assertOAuthHeaders(res) {
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(res.headers.get('x-frame-options'), 'DENY')
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.equal(res.headers.get('pragma'), 'no-cache')
}

test('Consent and API response security headers and invalid requests', async () => {
  // consent page CSP form-action includes ONLY the exact registered redirect origin
  await withServer(async ({ baseUrl }) => {
    // Remote ChatGPT style redirect
    const r1 = await startOAuth(baseUrl, { redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect', state: 'a' })
    assert.equal(r1.g.status, 302)
    const page1 = await fetch(r1.g.headers.get('location'))
    assert.equal(page1.status, 200)
    const csp1 = page1.headers.get('content-security-policy') || ''
    assert.ok(csp1.includes("form-action 'self' https://chatgpt.com;"), csp1)
    assert.ok(!csp1.includes('*'), csp1)
    assert.match(csp1, /frame-ancestors 'none'/)
    await page1.text()

    // Loopback redirect with a distinct port
    const r2 = await startOAuth(baseUrl, { redirectUri: 'http://127.0.0.1:9999/cb', state: 'b' })
    const page2 = await fetch(r2.g.headers.get('location'))
    assert.equal(page2.status, 200)
    const csp2 = page2.headers.get('content-security-policy') || ''
    assert.ok(csp2.includes("form-action 'self' http://127.0.0.1:9999;"), csp2)
    assert.ok(!csp2.includes('chatgpt.com'), csp2)
    await page2.text()

    // Unknown pending request: no redirect origin is added
    const missing = await fetch(`${baseUrl}/oauth/authorize?request=does-not-exist`)
    assert.equal(missing.status, 404)
    const cspMissing = missing.headers.get('content-security-policy') || ''
    assert.ok(cspMissing.includes("form-action 'self';"), cspMissing)
    await missing.text()

    // buildCsp only allows sanitized bare http(s) origins
    const csp = buildCsp('nonce123', {
      formActionOrigins: [
        'https://chatgpt.com/connector_platform_oauth_redirect',
        'javascript:alert(1)',
        'https://user:pass@chatgpt.com',
        'https://chatgpt.com',
        'https://chatgpt.com/extra',
        'https://evil.example.com',
      ],
    })
    assert.ok(csp.includes("form-action 'self' https://chatgpt.com https://evil.example.com;"), csp)
    assert.ok(!csp.includes('javascript:'))
    assert.ok(!csp.includes('user:pass'))
    assert.ok(!csp.includes('connector_platform'))
  })

  // /token and /revoke reject malformed or non-object JSON with 400 + OAuth security headers
  await withServer(async ({ baseUrl }) => {
    for (const endpoint of ['/token', '/revoke']) {
      for (const raw of ['null', '[]', '42', '"text"', 'true', '{bad json']) {
        const res = await fetch(`${baseUrl}${endpoint}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: raw,
        })
        assert.equal(res.status, 400, `${endpoint} body=${raw} status`)
        assertOAuthHeaders(res)
        const body = await res.json()
        assert.equal(body.error, 'invalid_request', `${endpoint} body=${raw} error`)
      }
      const wrongMethod = await fetch(`${baseUrl}${endpoint}`)
      assert.equal(wrongMethod.status, 405)
      assertOAuthHeaders(wrongMethod)
      await wrongMethod.text()
    }
  })

  // local HTML form pages use Referrer-Policy: same-origin (never no-referrer) while JSON OAuth responses stay no-referrer
  await withServer(async ({ baseUrl, token }) => {
    // Consent page (native POST form)
    const r1 = await startOAuth(baseUrl, {
      redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect',
      state: 'form-origin',
    })
    assert.equal(r1.g.status, 302)
    const consent = await fetch(r1.g.headers.get('location'))
    assert.equal(consent.status, 200)
    assert.equal(consent.headers.get('referrer-policy'), 'same-origin')
    const csp = consent.headers.get('content-security-policy') || ''
    assert.ok(csp.includes("form-action 'self' https://chatgpt.com;"), csp)
    const consentHtml = await consent.text()
    assert.match(consentHtml, /<form method="POST" action="\/oauth\/authorize">/)

    // Local dashboard, upload, inbox and approval pages also contain native forms.
    for (const route of ['/', '/upload', '/inbox']) {
      const res = await fetch(`${baseUrl}${route}`)
      assert.equal(res.status, 200, route)
      assert.equal(res.headers.get('referrer-policy'), 'same-origin', route)
      await res.text()
    }

    // Machine OAuth JSON endpoints keep no-referrer.
    const reg = await fetch(`${baseUrl}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Header Check', redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'] }),
    })
    assert.equal(reg.status, 201)
    assert.equal(reg.headers.get('referrer-policy'), 'no-referrer')
    await reg.text()
  })
})

test('Reject unsafe redirects and tunnel URLs', async () => {
  // redirect URI allowlist rejects userinfo URLs while keeping ChatGPT/OpenAI/loopback
  {
    for (const bad of [
      'https://user:pass@chatgpt.com/connector_platform_oauth_redirect',
      'https://user@chatgpt.com/connector_platform_oauth_redirect',
      'https://user:@chatgpt.com/connector_platform_oauth_redirect',
      'http://user:pass@127.0.0.1:9999/cb',
      'http://user@localhost:9999/cb',
      'https://chatgpt.com@evil.example.com/cb',
      'https://evil.example.com/cb',
      'http://example.com/cb',
    ]) {
      assert.equal(isAllowedRedirectUri(bad), false, `must reject ${bad}`)
    }
    for (const good of [
      'https://chatgpt.com/connector_platform_oauth_redirect',
      'https://chatgpt.com/connector/oauth/abc',
      'https://chatgpt.com/oauth/abc',
      'https://platform.openai.com/callback',
      'https://sub.openai.com/callback',
      'https://sub.chatgpt.com/callback',
      'http://127.0.0.1:9999/cb',
      'http://localhost:9999/cb',
    ]) {
      assert.equal(isAllowedRedirectUri(good), true, `must accept ${good}`)
    }

    await withServer(async ({ baseUrl }) => {
      const reg = await fetch(`${baseUrl}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['https://user:pass@chatgpt.com/connector_platform_oauth_redirect'] }),
      })
      assert.equal(reg.status, 400)
      await reg.text()
    })
  }

  // TRY_CLOUDFLARE_RE matches only exact valid quick-tunnel hosts
  {
    for (const bad of [
      'https://www.trycloudflare.com',
      'https://WWW.trycloudflare.com',
      'https://api.trycloudflare.com',
      'https://API.trycloudflare.com',
      'https://foo.trycloudflare.com.evil',
      'https://foo.trycloudflare.com:8443',
      'foo-https://bar.trycloudflare.com',
      'xhttps://bar.trycloudflare.com',
      'https://bar.trycloudflare.com:443',
      'https://user:pass@bar.trycloudflare.com',
      'http://bar.trycloudflare.com',
      'https://.trycloudflare.com',
      'https://-bad.trycloudflare.com',
      'https://bad-.trycloudflare.com',
    ]) {
      assert.equal(TRY_CLOUDFLARE_RE.test(bad), false, `regex must not match ${bad}`)
      assert.equal(extractQuickTunnelUrl(`prefix ${bad} suffix`), null, `extractor must reject ${bad}`)
    }
    assert.equal(TRY_CLOUDFLARE_RE.test('https://foo.trycloudflare.com'), true)
    assert.equal(TRY_CLOUDFLARE_RE.test('https://foo-bar-1.trycloudflare.com'), true)
    assert.equal(extractQuickTunnelUrl('INF |  https://foo-bar.trycloudflare.com  |'), 'https://foo-bar.trycloudflare.com')
    assert.equal(extractQuickTunnelUrl('see (https://quick.trycloudflare.com) now'), 'https://quick.trycloudflare.com')
    assert.equal(extractQuickTunnelUrl('https://quick.trycloudflare.com/path?x=1'), 'https://quick.trycloudflare.com')
  }

  // normalizePublicUrl requires https except for loopback hosts
  {
    assert.equal(normalizePublicUrl('https://example.com/'), 'https://example.com')
    assert.equal(normalizePublicUrl('https://public.trycloudflare.com/'), 'https://public.trycloudflare.com')
    assert.equal(normalizePublicUrl('http://127.0.0.1:8765/'), 'http://127.0.0.1:8765')
    assert.equal(normalizePublicUrl('http://localhost:8765/'), 'http://localhost:8765')
    assert.equal(normalizePublicUrl('http://[::1]:8765/'), 'http://[::1]:8765')

    for (const bad of [
      'http://example.com',
      'http://public.trycloudflare.com',
      'http://chatgpt.com',
      'http://192.168.1.20:8765',
      'http://10.0.0.5',
      'ftp://example.com',
      'not-a-url',
      '',
    ]) {
      if (!bad) {
        assert.equal(normalizePublicUrl(bad), null)
      } else {
        assert.throws(() => normalizePublicUrl(bad), undefined, `must reject ${bad}`)
      }
    }
  }
})

test('Reviewer 4 L2: client IP extraction trusts cf-connecting-ip only with cf-ray and uses rightmost XFF fallback', () => {
  assert.equal(extractClientIp({ headers: { 'cf-connecting-ip': '203.0.113.1', 'cf-ray': 'abc' } }), '203.0.113.1')
  assert.equal(
    extractClientIp({ headers: { 'cf-connecting-ip': '203.0.113.1', 'x-forwarded-for': '10.0.0.1, 192.0.2.7' } }),
    '192.0.2.7',
  )
  assert.equal(
    extractClientIp({ headers: { 'cf-connecting-ip': '203.0.113.1', 'cf-ray': ' ', 'x-forwarded-for': '10.0.0.1,192.0.2.8' } }),
    '192.0.2.8',
  )
  assert.equal(
    extractClientIp({ headers: { 'x-forwarded-for': '198.51.100.9, 203.0.113.4' }, socket: { remoteAddress: '127.0.0.1' } }),
    '203.0.113.4',
  )
  assert.equal(extractClientIp({ headers: {}, socket: { remoteAddress: '127.0.0.1' } }), '127.0.0.1')
})

test('Inbox filenames and cleanup after verified saves', async () => {
  // long inbox filenames keep their extension and stay within 120 chars
  {
    const longPng = `${'a'.repeat(140)}.png`
    assert.equal(sanitizeImageName(longPng), `${'a'.repeat(116)}.png`)
    const longJpeg = `${'b'.repeat(130)}.jpeg`
    assert.equal(sanitizeImageName(longJpeg), `${'b'.repeat(115)}.jpeg`)
    const longUpper = `${'c'.repeat(130)}.PNG`
    assert.equal(sanitizeImageName(longUpper), `${'c'.repeat(116)}.PNG`)
    const longUnknown = `${'d'.repeat(140)}.txt`
    const unknownOut = sanitizeImageName(longUnknown)
    assert.ok(unknownOut.endsWith('.png') && unknownOut.length <= 120)
    assert.equal(unknownOut, `${'d'.repeat(116)}.png`)
    // Path separators and invalid characters cannot survive; trailing dots/spaces are trimmed
    const traversal = sanitizeImageName(`../../evil\\${'e'.repeat(130)}.png`)
    assert.ok(!traversal.includes('/') && !traversal.includes('\\'))
    assert.ok(traversal.endsWith('.png') && traversal.length <= 120)
    const trailing = sanitizeImageName(`${'f'.repeat(116)}   .png`)
    assert.ok(trailing.endsWith('.png') && trailing.length <= 120)

    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-reg-inbox-'))
    try {
      const inbox = new ImageInbox(dataDir)
      const pngItem = await inbox.add({ name: longPng, base64: TINY_PNG_B64 })
      assert.ok(pngItem.name.length <= 120)
      assert.equal(pngItem.name, `${'a'.repeat(116)}.png`)
      assert.equal(pngItem.ext, 'png')

      const jpgItem = await inbox.add({ name: `${'b'.repeat(130)}.jpeg`, buffer: JPEG_BYTES })
      assert.ok(jpgItem.name.length <= 120)
      assert.equal(jpgItem.name, `${'b'.repeat(115)}.jpeg`)
      assert.equal(jpgItem.ext, 'jpeg')
      assert.equal(jpgItem.mimeType, 'image/jpeg')
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true })
    }
  }

  // inbox cleanup failure after a verified vault.image is reported as a warning, not a failed write
  await withServer(async ({ server, baseUrl, token }) => {
    const note = await server.bridge.vault.create('Note.md', '# Note\n')
    const item = await server.bridge.inbox.add({ name: 'shot.png', base64: TINY_PNG_B64 })
    const args = { storage: 'file', name: 'Assets/shot.png', note: 'Note.md', expected_version: note.version, inbox_id: item.id }

    // Simulate inbox cleanup failing after the vault asset + embed were already committed.
    const originalRemove = server.bridge.inbox.remove.bind(server.bridge.inbox)
    server.bridge.inbox.remove = async () => {
      throw new Error('simulated inbox cleanup failure')
    }
    try {
      const retry = await rpc(baseUrl, `Bearer ${token}`, 'tools/call', { name: 'image', arguments: args })
      assert.equal(retry.json.result.isError, false, retry.json.result.content[0].text)
      const result = JSON.parse(retry.json.result.content[0].text)
      assert.equal(result.verified, true)
      assert.equal(result.inbox_removed, null)
      assert.match(result.inbox_cleanup_warning, /simulated inbox cleanup failure/)
      assert.equal(result.asset.path, 'shot.png')
      assert.equal(result.asset.created, true)
      assert.ok(result.markdown.includes('![[shot.png]]'))
      const bytes = await fs.readFile(path.join(server.bridge.vault.root, 'shot.png'))
      assert.deepEqual(bytes, TINY_PNG)
    } finally {
      server.bridge.inbox.remove = originalRemove
    }
  })
})

test('Parse and repair complex Markdown links and nested images', async () => {
  // Markdown destinations with parentheses, angle brackets, and optional titles parse and rewrite
  {
    const samples = [
      ['[q](Question (1).md "Title")', 'Question (1).md', ' "Title")'],
      ["[b](Question (1).md 'T')", 'Question (1).md', " 'T')"],
      ['[c](Question (1).md (Paren Title))', 'Question (1).md', ' (Paren Title))'],
      ['[a](<Question (1).md> "Angle Title")', 'Question (1).md', '> "Angle Title")'],
      ['[d](<Question (1).md>)', 'Question (1).md', '>)'],
      ['[e](My%20Note.md "My Title")', 'My%20Note.md', ' "My Title")'],
    ]
    for (const [src, base, close] of samples) {
      const links = parseLinks(src)
      assert.equal(links.length, 1, src)
      assert.equal(links[0].kind, 'markdown', src)
      assert.equal(links[0].base, base, src)
      assert.equal(links[0].close, close, src)
      assert.equal(links[0].raw, src, src)
    }

    assert.equal(
      rewriteLinks('[q](Question (1).md "Title")', 'Index.md', 'Question (1).md', 'Archive/Question (1).md'),
      '[q](Archive/Question%20(1).md "Title")',
    )
    assert.equal(
      rewriteLinks('[a](<Question (1).md> "Angle Title")', 'Index.md', 'Question (1).md', 'Archive/Question (1).md'),
      '[a](<Archive/Question (1).md> "Angle Title")',
    )

    // Titles must not become part of the base or inflate link resolution
    const idx = buildLinkIndex(['Questions/Question (1).md', 'Questions/Index.md'])
    assert.equal(idx.byExact.has('questions/question (1).md "title"'), false)
  }

  // vault links/move/merge resolve and rewrite links with parentheses and titles
  await withVault(async (v) => {
    await v.create('Questions/Question (1).md', '# Solved question')
    await v.create(
      'Questions/Index.md',
      '[bare](Question (1).md "Bare Title") and [angle](<Question (1).md> \'Angle Title\') and [encoded](Question%20(1).md (Paren Title))',
    )
    const before = await v.links({ path: 'Questions/Index.md' })
    assert.equal(before.unresolved.length, 0)
    assert.equal(before.outgoing.filter((o) => o.to === 'Questions/Question (1).md').length, 3)

    await v.move('Questions/Question (1).md', 'Archive/Question (1).md')
    const movedContent = (await v.read('Questions/Index.md')).content
    const afterMove = await v.links({ path: 'Questions/Index.md' })
    assert.equal(afterMove.unresolved.length, 0)
    assert.equal(afterMove.outgoing.filter((o) => o.to === 'Archive/Question (1).md').length, 3)
    assert.ok(movedContent.includes('"Bare Title"'), movedContent)
    assert.ok(movedContent.includes("'Angle Title'"), movedContent)
    assert.ok(movedContent.includes('(Paren Title)'), movedContent)
    assert.ok(movedContent.includes('[bare](../Archive/Question%20(1).md "Bare Title")'), movedContent)
    assert.ok(movedContent.includes("[angle](<../Archive/Question (1).md> 'Angle Title')"), movedContent)
    assert.ok(movedContent.includes('[encoded](../Archive/Question%20(1).md (Paren Title))'), movedContent)

    // Target links to the weird filename with a title; merge rewrites title-preserving links.
    await v.create('Patterns/Main.md', 'Ref: [solved](../Archive/Question%20(1).md "Solved Q")')
    const src = await v.read('Archive/Question (1).md')
    const tgt = await v.read('Patterns/Main.md')
    const merged = await v.merge('Archive/Question (1).md', 'Patterns/Main.md', src.version, tgt.version)
    assert.equal(merged.verified, true)
    assert.ok(merged.content.includes('Ref: [solved](Main.md "Solved Q")'), merged.content)
    const afterMerge = await v.links({ path: 'Questions/Index.md' })
    assert.equal(afterMerge.unresolved.length, 0)
    assert.equal(afterMerge.outgoing.filter((o) => o.to === 'Patterns/Main.md').length, 3)
    const mergedIndexContent = (await v.read('Questions/Index.md')).content
    assert.ok(mergedIndexContent.includes('"Bare Title"'))
    assert.ok(mergedIndexContent.includes("'Angle Title'"))
    assert.ok(mergedIndexContent.includes('(Paren Title)'))
  })

  // nested [![alt](image)](outer) reports both links and rewrites the right destination
  await withVault(async (v, root) => {
    const src = '[![alt](Assets/Img.png)](Outer.md)'
    const parsed = parseLinks(src)
    assert.equal(parsed.length, 2)
    const outer = parsed.find((l) => !l.embed)
    const inner = parsed.find((l) => l.embed)
    assert.equal(outer.base, 'Outer.md')
    assert.equal(inner.base, 'Assets/Img.png')
    assert.equal(parsed.some((l) => l.base === 'Img.png'), false)

    await v.create('Outer.md', 'Outer body')
    await v.create('Main.md', 'Main body')
    await fs.mkdir(path.join(root, 'Assets'), { recursive: true })
    await fs.writeFile(path.join(root, 'Assets', 'Img.png'), TINY_PNG)
    await v.create('Index.md', src)

    const before = await v.links({ path: 'Index.md' })
    assert.equal(before.unresolved.length, 0)
    assert.equal(before.outgoing.length, 2)
    assert.equal(before.outgoing.find((o) => o.to === 'Outer.md')?.embed, false)
    assert.equal(before.outgoing.find((o) => o.to === 'Assets/Img.png')?.embed, true)

    await v.move('Outer.md', 'Archive/Outer.md')
    assert.equal((await v.read('Index.md')).content, '[![alt](Assets/Img.png)](Archive/Outer.md)')

    await v.move('Assets/Img.png', 'Images/New.png')
    assert.equal((await v.read('Index.md')).content, '[![alt](Images/New.png)](Archive/Outer.md)')

    // Merge rewrites only the outer destination; inner image stays intact.
    const srcNote = await v.read('Archive/Outer.md')
    const tgtNote = await v.read('Main.md')
    const merged = await v.merge('Archive/Outer.md', 'Main.md', srcNote.version, tgtNote.version)
    assert.equal(merged.verified, true)
    assert.equal((await v.read('Index.md')).content, '[![alt](Images/New.png)](Main.md)')
    const after = await v.links({ path: 'Index.md' })
    assert.equal(after.unresolved.length, 0)
    assert.equal(after.outgoing.find((o) => o.to === 'Main.md')?.embed, false)
    assert.equal(after.outgoing.find((o) => o.to === 'Images/New.png')?.embed, true)

    // Unit rewrite of the image inside the link updates only the inner destination.
    const idx = buildLinkIndex(['Index.md', 'Assets/Img.png', 'Images/New.png', 'Outer.md'])
    const innerRewrite = rewriteLinks(src, 'Index.md', 'Assets/Img.png', 'Images/New.png', {
      vaultIndex: idx,
      newVaultIndex: buildLinkIndex(['Index.md', 'Images/New.png', 'Outer.md']),
    })
    assert.equal(innerRewrite, '[![alt](Images/New.png)](Outer.md)')
  })
})

test('Protect code and math while resolving currency prose', async () => {
  // indented, list-indented, and blockquote fenced code blocks stay inert
  await withVault(async (v) => {
    const content = [
      '- item',
      '  ```',
      '  [[HiddenA]]',
      '',
      '  [[HiddenB]]',
      '  ```',
      '- ```md',
      '  [[HiddenC]]',
      '  ```',
      '   ```',
      '   [[HiddenD]]',
      '   ```',
      '> ```',
      '> [[HiddenE]]',
      '>',
      '> [[HiddenF]]',
      '> ```',
      '[[RealA]]',
      '',
      'Text `[[HiddenG]]` and',
      '    ```',
      '    [[HiddenH]]',
      '',
      '    [[HiddenI]]',
      '    ```',
      '[[RealB]]',
    ].join('\n')
    const links = parseLinks(content)
    assert.deepEqual(links.map((l) => l.base), ['RealA', 'RealB'])

    await v.create('Notes/Target.md', 'target')
    await v.create(
      'Notes/Index.md',
      '- item\n  ```\n  [[Notes/Target]]\n\n  [[Notes/TargetTwo]]\n  ```\n\nReal [[Notes/Target]]\n',
    )
    await v.move('Notes/Target.md', 'Archive/Target.md')
    const moved = (await v.read('Notes/Index.md')).content
    assert.ok(moved.includes('  [[Notes/Target]]\n'), moved)
    assert.ok(moved.includes('  [[Notes/TargetTwo]]\n'), moved)
    assert.ok(moved.includes('\nReal [[Archive/Target]]\n'), moved)
    const analysis = await v.links({ path: 'Notes/Index.md' })
    assert.equal(analysis.outgoing.length, 1)
    assert.equal(analysis.outgoing[0].to, 'Archive/Target.md')
  })

  // currency dollar prose does not hide real links; valid math stays immune
  await withVault(async (v, root) => {
    const currency = 'Price $5 for [[Formula]] and $10 for [[Other]].'
    assert.deepEqual(parseLinks(currency).map((l) => l.base), ['Formula', 'Other'])
    const multiline = 'Price $5\nsee [[Formula]] and $10'
    assert.deepEqual(parseLinks(multiline).map((l) => l.base), ['Formula'])
    const mixed = 'It costs $5, see [[Formula]], and $10 more. Math $x + [[Hidden]] = z$ hides it.'
    assert.deepEqual(parseLinks(mixed).map((l) => l.base), ['Formula'])
    const display = '$$[[HiddenDisplay]]$$ and $[[HiddenInline]]$ and escaped \\$[[VisibleEscaped]]$'
    assert.deepEqual(parseLinks(display).map((l) => l.base), ['VisibleEscaped'])

    await v.create('Formula.md', 'formula')
    await v.create('Other.md', 'other')
    await fs.writeFile(
      path.join(root, 'Index.md'),
      'Price $5 for [[Formula]] and $10 for [[Other]].\nMath $x + y$ and [[Formula]].\n',
    )
    await v.move('Formula.md', 'Archive/Equation.md')
    const moved = (await v.read('Index.md')).content
    assert.ok(moved.includes('Price $5 for [[Equation]] and $10 for [[Other]].'), moved)
    assert.ok(moved.includes('Math $x + y$ and [[Equation]].'), moved)
    const analysis = await v.links({ path: 'Index.md' })
    assert.equal(analysis.unresolved.length, 0)
    assert.equal(analysis.outgoing.filter((o) => o.to === 'Archive/Equation.md').length, 2)
  })
})

test('Study notes, Unicode tags and formula references', () =>
  withVault(async (v) => {
    // digit-leading and Unicode body tags are extracted, searchable, and pure numbers rejected
    {
      const meta = extractMetadata('Body #9709/p1 #2026exam #математика #math #123 #4567 (also #9709)')
      assert.ok(meta.tags.includes('9709/p1'), JSON.stringify(meta.tags))
      assert.ok(meta.tags.includes('2026exam'), JSON.stringify(meta.tags))
      assert.ok(meta.tags.includes('математика'), JSON.stringify(meta.tags))
      assert.ok(meta.tags.includes('math'), JSON.stringify(meta.tags))
      // Purely numeric tags (#123, #4567, standalone #9709) are rejected; #9709/p1 stays valid.
      assert.ok(!meta.tags.includes('9709'), JSON.stringify(meta.tags))
      assert.ok(!meta.tags.includes('123'), JSON.stringify(meta.tags))
      assert.ok(!meta.tags.includes('4567'), JSON.stringify(meta.tags))

      await v.create('Notes/Tagged.md', '# Heading\n\n#9709/p1 #2026exam #математика #math #123\n')
      const read = await v.read('Notes/Tagged.md')
      assert.ok(read.tags.includes('9709/p1'))
      assert.ok(read.tags.includes('2026exam'))
      assert.ok(read.tags.includes('математика'))
      assert.ok(read.tags.includes('math'))
      assert.ok(!read.tags.includes('123'))

      for (const q of ['tag:#9709', 'tag:#9709/p1', 'tag:#2026exam', 'tag:#математика', 'tag:#math']) {
        const hits = await v.search(q)
        assert.equal(hits.length, 1, `${q} should match Notes/Tagged.md`)
        assert.equal(hits[0].path, 'Notes/Tagged.md')
      }
      assert.equal((await v.search('tag:#123')).length, 0)
      assert.equal((await v.search('tag:#4567')).length, 0)
    }

    // formula usage references and pattern membership updates stay link-complete without duplicates
    {
      await v.create('Concepts/Limit.md', 'limit concept')
      await v.create('Formulas/Quadratic Formula.md', '# Quadratic Formula\n\nUsage:\n- [[Questions/Q1]]\n')
      await v.create('Patterns/Quadratic Pattern.md', '# Quadratic Pattern\n\nMembers:\n- [[Formulas/Quadratic Formula]]\n')
      await v.create('Questions/Q1.md', 'question one')
      await v.create('Questions/Q2.md', 'question two')

      // Update formula usage via patch (adds Q2 while preserving Q1 and math/body text)
      const formula = await v.read('Formulas/Quadratic Formula.md')
      const patched = await v.patch(
        'Formulas/Quadratic Formula.md',
        '- [[Questions/Q1]]',
        '- [[Questions/Q1]]\n- [[Questions/Q2]]',
        formula.version,
      )
      assert.equal(patched.verified, true)
      assert.equal(patched.content, '# Quadratic Formula\n\nUsage:\n- [[Questions/Q1]]\n- [[Questions/Q2]]\n')

      // addLink for an already-present usage entry is idempotent and does not duplicate it
      const dupUsage = await v.addLink('Formulas/Quadratic Formula.md', 'Questions/Q2.md', patched.version)
      assert.equal(dupUsage.added, false)
      assert.equal(dupUsage.idempotent, true)
      assert.equal(dupUsage.version, patched.version)
      assert.equal((dupUsage.content.match(/\[\[Questions\/Q2\]\]/g) || []).length, 1)

      // Pattern membership: addLink adds new member once, then is idempotent
      const pattern = await v.read('Patterns/Quadratic Pattern.md')
      const added = await v.addLink('Patterns/Quadratic Pattern.md', 'Questions/Q2.md', pattern.version)
      assert.equal(added.added, true)
      assert.equal(added.verified, true)
      assert.equal((added.content.match(/\[\[Questions\/Q2\]\]/g) || []).length, 1)
      const again = await v.addLink('Patterns/Quadratic Pattern.md', 'Questions/Q2.md', added.version)
      assert.equal(again.added, false)
      assert.equal(again.idempotent, true)
      assert.equal(again.version, added.version)
      assert.equal((again.content.match(/\[\[Questions\/Q2\]\]/g) || []).length, 1)

      // Append prose + a membership reference, then addLink for that reference is idempotent
      const appended = await v.append(
        'Patterns/Quadratic Pattern.md',
        'Related: [[Concepts/Limit]] and [[Questions/Q2|Q2]].',
        again.version,
      )
      assert.equal(appended.verified, true)
      const dupLimit = await v.addLink('Patterns/Quadratic Pattern.md', 'Concepts/Limit.md', appended.version)
      assert.equal(dupLimit.added, false)
      assert.equal(dupLimit.idempotent, true)
      assert.equal(dupLimit.version, appended.version)
      assert.equal((dupLimit.content.match(/\[\[Concepts\/Limit\]\]/g) || []).length, 1)

      // Link graph is complete for formula usage and pattern membership
      const formulaLinks = await v.links({ path: 'Formulas/Quadratic Formula.md' })
      assert.equal(formulaLinks.unresolved.length, 0)
      assert.equal(formulaLinks.ambiguous.length, 0)
      assert.deepEqual(formulaLinks.outgoing.map((o) => o.to).sort(), ['Questions/Q1.md', 'Questions/Q2.md'])

      const patternLinks = await v.links({ path: 'Patterns/Quadratic Pattern.md' })
      assert.equal(patternLinks.unresolved.length, 0)
      assert.equal(patternLinks.ambiguous.length, 0)
      assert.deepEqual(
        [...new Set(patternLinks.outgoing.map((o) => o.to))].sort(),
        ['Concepts/Limit.md', 'Formulas/Quadratic Formula.md', 'Questions/Q2.md'],
      )
      assert.equal(patternLinks.outgoing.filter((o) => o.to === 'Questions/Q2.md').length, 2)

      const q2Backlinks = await v.links({ path: 'Questions/Q2.md' })
      const froms = [...new Set(q2Backlinks.backlinks.map((b) => b.from))].sort()
      assert.deepEqual(froms, ['Formulas/Quadratic Formula.md', 'Patterns/Quadratic Pattern.md'])
      assert.equal(q2Backlinks.backlinks.filter((b) => b.from === 'Patterns/Quadratic Pattern.md').length, 2)

      const q1Backlinks = await v.links({ path: 'Questions/Q1.md' })
      assert.deepEqual(q1Backlinks.backlinks.map((b) => b.from), ['Formulas/Quadratic Formula.md'])
    }
  }))

test('Stale previews and rollback of failed writes and moves', async () => {
  // stale expected_version reports conflict even when proposed content equals current
  await withVault(async (v) => {
    await v.create('Note.md', 'same content')
    const note = await v.read('Note.md')

    const stale = await v.preview('Note.md', note.content, '0'.repeat(64))
    assert.equal(stale.action, 'conflict')
    assert.ok(stale.conflict)
    assert.equal(stale.mutated, false)

    const staleChanged = await v.preview('Note.md', 'different content', '0'.repeat(64))
    assert.equal(staleChanged.action, 'conflict')

    const noop = await v.preview('Note.md', note.content, note.version)
    assert.equal(noop.action, 'noop')
    assert.equal(noop.conflict, null)

    const update = await v.preview('Note.md', 'new content', note.version)
    assert.equal(update.action, 'update')
    assert.equal(update.mutated, false)
    assert.equal((await v.read('Note.md')).content, 'same content', 'preview must never mutate')
  })

  // failed nested create leaves no files or newly created empty parent directories
  {
    await withVault(
      async (v, root) => {
        await v.create('Existing.md', 'existing')
        const before = await walkAllFiles(root)
        await assert.rejects(v.create('Deep/Nested/Note.md', 'never'), /simulated create failure/)
        assert.deepEqual(await walkAllFiles(root), before)
        await assert.rejects(fs.stat(path.join(root, 'Deep')), { code: 'ENOENT' })
      },
      { _createWriteHook: async (target) => { if (target.endsWith('Note.md')) throw new Error('simulated create failure') } },
    )
  }

  // failed move link repair rolls back rename and removes newly created destination folders
  {
    let injected = false
    await withVault(
      async (v, root) => {
        await v.create('Notes/Note.md', 'note body')
        await v.create('Index.md', '[[Notes/Note]]')
        const before = await walkAllFiles(root)
        await assert.rejects(v.move('Notes/Note.md', 'Archive/Sub/Note.md'), /simulated repair failure/)
        assert.equal(injected, true)
        assert.deepEqual(await walkAllFiles(root), before)
        assert.equal((await v.read('Notes/Note.md')).content, 'note body')
        assert.equal((await v.read('Index.md')).content, '[[Notes/Note]]')
        await assert.rejects(fs.stat(path.join(root, 'Archive')), { code: 'ENOENT' })
      },
      {
        _atomicWriteHook: async (target, content) => {
          if (!injected && target.endsWith('Index.md') && content.includes('Archive/Sub/Note')) {
            injected = true
            throw new Error('simulated repair failure')
          }
        },
      },
    )
  }
})

test('Validate folder arguments and isolate merge archives', async () => {
  // merge rejects dataDir reaching the live vault via junction/symlink, including missing children
  {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-reg-junction-'))
    const root = path.join(base, 'vault')
    const alias = path.join(base, 'alias')
    await fs.mkdir(root, { recursive: true })
    try {
      await fs.symlink(root, alias, process.platform === 'win32' ? 'junction' : 'dir')

      // Direct dataDir alias + nested nonexistent child behind the junction
      for (const dataDir of [alias, path.join(alias, 'nested', 'missing-child')]) {
        const v = new Vault(root, { dataDir })
        await v.init()
        if (!(await v.list()).some((e) => e.name === 'Source.md')) {
          await v.create('Source.md', 'source body')
          await v.create('Target.md', 'target body')
        }
        const src = await v.read('Source.md')
        const tgt = await v.read('Target.md')
        const beforeEntries = (await fs.readdir(root)).sort()
        await assert.rejects(
          v.merge('Source.md', 'Target.md', src.version, tgt.version),
          /dataDir must be outside the live vault root/,
        )
        assert.deepEqual((await fs.readdir(root)).sort(), beforeEntries, 'merge must create nothing inside the vault')
        assert.equal((await v.read('Source.md')).content, 'source body')
        assert.equal((await v.read('Target.md')).content, 'target body')
        // No trash or missing child directories leaked into the vault through the junction
        assert.equal((await v.list()).some((e) => e.name === 'nested' || e.name === 'trash'), false)
      }
      // Sanity: the junction itself resolves to the vault
      assert.equal(await fs.realpath(alias), await fs.realpath(root))
    } finally {
      await fs.rm(base, { recursive: true, force: true })
    }
  }

  // folder arguments accept a single trailing slash across tools while file paths stay strict
  await withVault(async (v, root) => {
    await v.create('Concepts/Alpha.md', 'alpha [[Concepts/Beta]]')
    await v.create('Concepts/Beta.md', 'beta')
    await v.create('Inbox/One.md', 'one')

    // list(folder)
    const listed = await v.list('Concepts/')
    assert.deepEqual(listed.map((x) => x.path).sort(), ['Concepts/Alpha.md', 'Concepts/Beta.md'])

    // search(folder) - Alpha also matches because its body links to Concepts/Beta
    const found = await v.search('beta', { folder: 'Concepts/' })
    assert.deepEqual(found.map((x) => x.path).sort(), ['Concepts/Alpha.md', 'Concepts/Beta.md'])
    assert.equal((await v.search('alpha', { folder: 'Concepts/' })).length, 1)

    // links(folder)
    const lk = await v.links({ folder: 'Concepts/' })
    assert.equal(lk.unresolved.length, 0)
    assert.equal(lk.outgoing.length, 1)
    assert.equal(lk.outgoing[0].to, 'Concepts/Beta.md')

    // mkdir(path/)
    const made = await v.mkdir('Archive/New/')
    assert.equal(made.path, 'Archive/New')
    assert.equal((await fs.stat(path.join(root, 'Archive', 'New'))).isDirectory(), true)

    // move(folder/, folder/) and link repair
    const movedInbox = await v.move('Inbox/', 'Archive/Inbox/')
    assert.equal(movedInbox.isFolder, true)
    assert.equal(movedInbox.to, 'Archive/Inbox')
    assert.equal((await v.read('Archive/Inbox/One.md')).content, 'one')

    await v.create('Index.md', '[[Concepts/Alpha]]')
    const movedFolder = await v.move('Concepts/', 'Archive/Concepts')
    assert.equal(movedFolder.isFolder, true)
    assert.equal(movedFolder.to, 'Archive/Concepts')
    assert.equal((await v.read('Index.md')).content, '[[Archive/Concepts/Alpha]]')
    assert.equal((await v.read('Archive/Concepts/Alpha.md')).content, 'alpha [[Archive/Concepts/Beta]]')

    // Move again with both trailing slashes
    const movedAgain = await v.move('Archive/Inbox/', 'Archive/InboxMoved/')
    assert.equal(movedAgain.to, 'Archive/InboxMoved')
    assert.equal((await v.read('Archive/InboxMoved/One.md')).content, 'one')

    // File paths remain strict
    await assert.rejects(v.read('Archive/Concepts/Alpha.md/'), /Only Markdown notes|Invalid vault path/)
    await assert.rejects(v.create('Bad.md/', 'x'), /Markdown required|Invalid vault path/)
    await assert.rejects(v.move('Archive/Concepts/Alpha.md', 'Archive/Concepts/Alpha2.md/'), /File paths must not end with \//)
    await assert.rejects(v.move('Archive/Concepts/Alpha.md/', 'Archive/Concepts/Alpha2.md'), /File paths must not end with \//)
    assert.equal((await v.read('Archive/Concepts/Alpha.md')).content.includes('alpha'), true)
    await assert.rejects(fs.stat(path.join(root, 'Archive', 'Concepts', 'Alpha2.md')), { code: 'ENOENT' })

    // Double slashes / root-only slash still rejected everywhere
    await assert.rejects(v.list('Archive//'), /Invalid vault path/)
    await assert.rejects(v.list('/'), /Invalid vault path/)
    await assert.rejects(v.search('x', { folder: 'Archive//' }), /Invalid vault path/)
    await assert.rejects(v.search('x', { folder: '/' }), /Invalid vault path/)
    await assert.rejects(v.links({ folder: 'Archive//' }), /Invalid vault path/)
    await assert.rejects(v.links({ folder: '/' }), /Invalid vault path/)
    await assert.rejects(v.mkdir('Double//'), /Invalid vault path/)
    await assert.rejects(v.mkdir('/'), /Invalid vault path/)
    await assert.rejects(v.move('Archive/Concepts/', 'Archive/Concepts//'), /Invalid vault path/)
    await assert.rejects(v.addLink('Index.md/', 'Archive/Concepts/Alpha.md', 'x'), /Invalid vault path|Only Markdown notes can be read|Markdown required/)
    await assert.rejects(v.addLink('Index.md', 'Archive/Concepts/Alpha.md/', 'x'), /Invalid vault path|Markdown required/)
    await assert.rejects(v.resolve('Archive/Concepts/Alpha.md/'), /Invalid vault path/)
  })
})

// ===========================================================================
// Browser form compatibility: local HTML form pages must NOT send
// Referrer-Policy: no-referrer, because Chromium serializes Origin as "null"
// on native form POSTs from such pages, breaking exact local Origin checks.
// ===========================================================================

// ===========================================================================
// ChatGPT Web connector interop: MCP tool-result JSON must not use a top-level
// `content` field (ChatGPT drops sibling fields and reports {}). Note text is
// exposed as `markdown` instead.
// ===========================================================================

test('MCP tool results expose note text as markdown (no top-level content field) for ChatGPT Web compatibility', () =>
  withServer(async ({ server, baseUrl, token }) => {
    const src = '# Note\n\nInline $x^2$ and $$\\frac{1}{2}$$\n'
    const direct = await server.bridge.vault.create('Note.md', src)

    const read = await rpc(baseUrl, `Bearer ${token}`, 'tools/call', { name: 'read', arguments: { path: 'Note.md' } })
    assert.equal(read.res.isError, undefined)
    assert.equal(read.json.result.isError, false)
    const body = JSON.parse(read.json.result.content[0].text)
    assert.equal(body.markdown, src)
    assert.equal(Object.prototype.hasOwnProperty.call(body, 'content'), false)
    assert.equal(body.path, 'Note.md')
    assert.equal(body.version, direct.version)
    assert.equal(body.size, Buffer.byteLength(src, 'utf8'))

    // Approved write result also exposes markdown, not content.
    const args = { path: 'Created.md', content: 'Created $a+b$' }
    const retry = await rpc(baseUrl, `Bearer ${token}`, 'tools/call', { name: 'create', arguments: args })
    assert.equal(retry.json.result.isError, false)
    const created = JSON.parse(retry.json.result.content[0].text)
    assert.equal(created.markdown, 'Created $a+b$')
    assert.equal(created.verified, true)
    assert.equal(Object.prototype.hasOwnProperty.call(created, 'content'), false)

    // Arrays and non-note objects are unchanged.
    const list = await rpc(baseUrl, `Bearer ${token}`, 'tools/call', { name: 'list', arguments: {} })
    const entries = JSON.parse(list.json.result.content[0].text)
    assert.ok(Array.isArray(entries))
    assert.deepEqual(entries.map((e) => e.name), ['Created.md', 'Note.md'])
    assert.deepEqual(formatToolResult({ path: 'X.md', content: 'hi' }), { path: 'X.md', markdown: 'hi' })
    assert.deepEqual(formatToolResult([{ content: 'keep' }]), [{ content: 'keep' }])
  }))
