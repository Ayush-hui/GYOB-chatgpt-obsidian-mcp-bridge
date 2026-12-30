import {
  escapeHtml,
  isLocalAdminRequest,
  isSameExactOrigin,
  MAX_REQUEST_BYTES,
  randomToken,
} from './config.js'

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  pragma: 'no-cache',
}

function sanitizeOrigin(origin) {
  if (typeof origin !== 'string' || !origin) return null
  try {
    const u = new URL(origin)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
    if (u.username || u.password) return null
    // Must be a bare origin (scheme + host + optional port), not a path/query/fragment.
    if (u.origin !== origin) return null
    return u.origin
  } catch {
    return null
  }
}

export function buildCsp(nonce, { formActionOrigins = [] } = {}) {
  const scriptSrc = nonce ? `'nonce-${nonce}'` : "'none'"
  // Chromium enforces form-action on the redirect target of a form POST. Local OAuth consent
  // pages allow 'self' plus ONLY the exact registered redirect origin (never a wildcard).
  const formAction = ["'self'"]
  for (const origin of formActionOrigins || []) {
    const clean = sanitizeOrigin(origin)
    if (clean && !formAction.includes(clean)) formAction.push(clean)
  }
  return `default-src 'none'; script-src ${scriptSrc}; style-src 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; form-action ${formAction.join(' ')}; frame-ancestors 'none'; base-uri 'none'`
}

function sendHtml(res, status, html, nonce = null, cspOptions = {}) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': buildCsp(nonce, cspOptions),
    ...SECURITY_HEADERS,
    // Chromium serializes Origin as "null" on native form POSTs from pages served with
    // Referrer-Policy: no-referrer. HTML pages here contain same-origin forms whose exact
    // Origin must reach mutationAllowed, so only send same-origin referrers (never cross-origin).
    'referrer-policy': 'same-origin',
  })
  res.end(html)
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    ...SECURITY_HEADERS,
  })
  res.end(JSON.stringify(body))
}

async function readBodyBuffer(req, maxBytes = MAX_REQUEST_BYTES) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > maxBytes) throw new Error('Request too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function parseFormUrlEncoded(buf) {
  const out = {}
  const sp = new URLSearchParams(buf.toString('utf8'))
  for (const [k, v] of sp.entries()) out[k] = v
  return out
}

/**
 * Minimal zero-dependency multipart/form-data parser for local screenshot uploads.
 */
function parseMultipartFile(buf, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || '')
  if (!m) throw new Error('Missing multipart boundary')
  const boundary = Buffer.from(`--${m[1] || m[2]}`)
  const parts = []
  let start = buf.indexOf(boundary)
  while (start !== -1) {
    start += boundary.length
    if (buf.subarray(start, start + 2).equals(Buffer.from('--'))) break
    if (buf.subarray(start, start + 2).equals(Buffer.from('\r\n'))) start += 2
    else if (buf[start] === 10) start += 1
    const next = buf.indexOf(boundary, start)
    if (next === -1) break
    let part = buf.subarray(start, next)
    // Trim trailing CRLF
    if (part.length >= 2 && part[part.length - 2] === 13 && part[part.length - 1] === 10) {
      part = part.subarray(0, part.length - 2)
    } else if (part.length >= 1 && part[part.length - 1] === 10) {
      part = part.subarray(0, part.length - 1)
    }
    const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'))
    const sepLen = headerEnd !== -1 ? 4 : 2
    const idx = headerEnd !== -1 ? headerEnd : part.indexOf(Buffer.from('\n\n'))
    if (idx === -1) {
      start = next
      continue
    }
    const headerText = part.subarray(0, idx).toString('utf8')
    const data = part.subarray(idx + sepLen)
    const fnMatch = /filename="([^"]*)"/i.exec(headerText)
    const nameMatch = /name="([^"]*)"/i.exec(headerText)
    parts.push({ fieldName: nameMatch?.[1] || '', fileName: fnMatch?.[1] || '', data })
    start = next
  }
  const fields = {}
  for (const p of parts) {
    if (!p.fileName && p.fieldName) fields[p.fieldName] = p.data.toString('utf8')
  }
  const filePart = parts.find((p) => p.fileName || p.fieldName === 'file' || p.fieldName === 'image')
  if (!filePart || filePart.data.length === 0) throw new Error('No image file found in upload')
  return { name: filePart.fileName || 'screenshot.png', buffer: filePart.data, fields }
}

/**
 * Exact-origin check for local mutating requests: when an Origin header is present
 * it must match the server's actual local scheme+hostname+port (no arbitrary loopback ports).
 * Non-browser local clients that omit Origin are still subject to the loopback Host + proxy checks.
 */
function isSameLocalOrigin(req, expectedBaseUrl) {
  const origin = req.headers.origin
  if (!origin) return true
  return isSameExactOrigin(origin, expectedBaseUrl)
}

/**
 * Reject cross-site browser requests when the browser supplies Sec-Fetch-Site.
 */
function isAllowedFetchSite(req) {
  const raw = req.headers['sec-fetch-site']
  if (raw === undefined) return true
  const v = String(raw).trim().toLowerCase()
  return v === 'same-origin' || v === 'none'
}

const BASE_CSS = `
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; background:#0d1016; color:#e6e9ef; line-height:1.5; }
  header { border-bottom:1px solid #222836; padding:16px 24px; background:#12161f; display:flex; align-items:center; justify-content:space-between; gap:16px; flex-wrap:wrap; }
  header a { color:#cbd5e1; text-decoration:none; margin-left:16px; font-size:14px; }
  header a:hover { color:#fff; }
  .brand { font-weight:700; font-size:16px; color:#fff; text-decoration:none; margin:0; }
  main { max-width:960px; margin:28px auto; padding:0 20px 60px; }
  .card { background:#151923; border:1px solid #252c3b; border-radius:12px; padding:22px; margin-bottom:20px; }
  h1 { margin:0 0 8px; font-size:22px; }
  h2 { margin:0 0 12px; font-size:16px; color:#dbe3f0; }
  .muted { color:#8f9bb0; font-size:13px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:14px; }
  .stat { background:#0f131b; border:1px solid #222836; border-radius:8px; padding:14px; }
  .stat .label { color:#8f9bb0; font-size:12px; text-transform:uppercase; letter-spacing:.04em; }
  .stat .val { font-size:15px; font-weight:600; margin-top:4px; word-break:break-all; font-family: ui-monospace, monospace; }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th, td { text-align:left; padding:9px 10px; border-bottom:1px solid #222836; vertical-align:top; }
  th { color:#8f9bb0; font-weight:600; width:220px; }
  .mono { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size:12.5px; word-break:break-all; }
  .warn { background:#33240f; border:1px solid #6e4a14; color:#fcd34d; padding:10px 14px; border-radius:8px; font-size:13px; margin-bottom:14px; }
  pre { background:#0b0e13; border:1px solid #222836; border-radius:8px; padding:14px; overflow:auto; max-height:420px; font-size:12.5px; white-space:pre-wrap; word-break:break-word; margin:0; }
  .actions { display:flex; gap:12px; margin-top:18px; flex-wrap:wrap; }
  button, .btn { padding:10px 18px; border-radius:8px; border:1px solid #353e52; background:#232936; color:#fff; font-size:14px; font-weight:600; cursor:pointer; text-decoration:none; display:inline-block; }
  .btn-deny { background:#b91c1c; border-color:#991b1b; }
  .btn-deny:hover { background:#991b1b; }
  .btn-primary { background:#2563eb; border-color:#1d4ed8; }
  .btn-primary:hover { background:#1d4ed8; }
  .dropzone { border:2px dashed #3a455e; border-radius:12px; padding:38px 20px; text-align:center; background:#0f131b; cursor:pointer; transition:border-color .15s, background .15s; }
  .dropzone.drag { border-color:#60a5fa; background:#142038; }
  .thumb { width:64px; height:64px; object-fit:cover; border-radius:6px; border:1px solid #2b3447; background:#0b0e13; }
  .inbox-row { display:flex; align-items:center; gap:14px; padding:12px 0; border-bottom:1px solid #222836; }
  .inbox-row:last-child { border-bottom:none; }
  .grow { flex:1; min-width:0; }
`

function pageShell(title, body, nonce = null) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} — Obsidian Bridge</title>
<style>${BASE_CSS}</style>
</head>
<body>
<header>
  <a class="brand" href="/">Obsidian Bridge</a>
  <nav>
    <a href="/">Dashboard</a>
    <a href="/upload">Upload Screenshot</a>
    <a href="/inbox">Inbox</a>
  </nav>
</header>
<main>${body}</main>
</body>
</html>`
}

export function createAdminHandler({ vault, auth, inbox, getLocalUrl }) {
  // Per-page CSRF tokens for local upload/inbox pages (bounded, TTL-limited, multi-use per page lifetime).
  const pageTokens = new Map()
  const PAGE_TOKEN_TTL_MS = 60 * 60 * 1000
  const MAX_PAGE_TOKENS = 500
  const issuePageToken = () => {
    const now = Date.now()
    for (const [t, issuedAt] of pageTokens) {
      if (now - issuedAt > PAGE_TOKEN_TTL_MS) pageTokens.delete(t)
    }
    while (pageTokens.size >= MAX_PAGE_TOKENS) {
      pageTokens.delete(pageTokens.keys().next().value)
    }
    const token = randomToken(24)
    pageTokens.set(token, now)
    return token
  }
  const verifyPageToken = (token) => {
    if (typeof token !== 'string' || !token) return false
    const issuedAt = pageTokens.get(token)
    if (issuedAt === undefined) return false
    if (Date.now() - issuedAt > PAGE_TOKEN_TTL_MS) {
      pageTokens.delete(token)
      return false
    }
    return true
  }
  const mutationAllowed = (req) => isSameLocalOrigin(req, getLocalUrl()) && isAllowedFetchSite(req)
  const tokenFromRequest = (req, params) => {
    const header = req.headers['x-csrf-token']
    if (typeof header === 'string' && header) return header
    if (params && typeof params.csrf === 'string') return params.csrf
    return ''
  }
  const localErrorHtml = (status, title, detail) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head>
<body style="font-family:system-ui,sans-serif;background:#0f1115;color:#e6e8ec;padding:32px;"><main style="max-width:520px;margin:0 auto;background:#171a21;border:1px solid #4c2329;border-radius:12px;padding:24px;"><h1 style="margin:0 0 8px;font-size:20px;color:#f87171;">${escapeHtml(title)}</h1><p style="margin:0;color:#b8c0cc;font-size:14px;line-height:1.5;">${escapeHtml(detail)}</p></main></body></html>`

  return async function handleAdmin(req, res, url) {
    // STRICT local-only check: blocks non-loopback Host headers AND proxied/tunnel requests
    if (!isLocalAdminRequest(req)) {
      return sendJson(res, 403, { error: 'Forbidden: admin interface is accessible from localhost only' })
    }

    const pathname = url.pathname

    // Local-only OAuth consent routes (the public /authorize endpoint only redirects here)
    if (pathname === '/oauth/authorize' && req.method === 'GET') {
      const out = auth.handleLocalAuthorizeGet(url.searchParams.get('request') || '')
      return sendHtml(res, out.status, out.html, null, {
        formActionOrigins: out.redirectOrigin ? [out.redirectOrigin] : [],
      })
    }
    if (pathname === '/oauth/authorize' && req.method === 'POST') {
      if (!mutationAllowed(req)) {
        return sendHtml(res, 403, localErrorHtml(403, 'Cross-origin request rejected', 'OAuth approval is only accepted from the exact local bridge origin.'))
      }
      let params
      try {
        const buf = await readBodyBuffer(req, 64_000)
        const ctype = (req.headers['content-type'] || '').toLowerCase()
        if (ctype.includes('application/json')) {
          try {
            params = JSON.parse(buf.toString('utf8') || '{}')
          } catch {
            return sendHtml(res, 400, localErrorHtml(400, 'Invalid request', 'Malformed JSON body.'))
          }
          if (!params || typeof params !== 'object' || Array.isArray(params)) {
            return sendHtml(res, 400, localErrorHtml(400, 'Invalid request', 'JSON object body required.'))
          }
        } else {
          params = parseFormUrlEncoded(buf)
        }
      } catch {
        return sendHtml(res, 400, localErrorHtml(400, 'Invalid request', 'Could not read OAuth approval request body.'))
      }
      const out = await auth.handleLocalAuthorizePost(params)
      if (out.location) {
        res.writeHead(out.status, { location: out.location, ...SECURITY_HEADERS })
        return res.end()
      }
      return sendHtml(res, out.status, out.html)
    }

    // POST /admin/revoke-all
    if (pathname === '/admin/revoke-all' && req.method === 'POST') {
      const authHeader = req.headers.authorization || ''
      const bearer = /^Bearer\s+(\S+)$/i.exec(authHeader)?.[1]
      const headerToken = req.headers['x-admin-token']
      const supplied = bearer || (typeof headerToken === 'string' ? headerToken : '')
      if (!auth.verifyAdminToken(supplied)) {
        return sendJson(res, 401, { error: 'Invalid or missing admin token' })
      }
      const counts = await auth.revokeAll({ includeClients: url.searchParams.get('clients') === '1' })
      return sendJson(res, 200, { revoked: true, counts })
    }

    // GET / (local dashboard)
    if (pathname === '/' && req.method === 'GET') {
      const items = await inbox.list()
      const stats = auth.getStats()
      const body = `
        <div class="card">
          <h1>Local Bridge Dashboard</h1>
          <p class="muted">Vault-scoped MCP bridge for ChatGPT Web. This dashboard is local-only (not exposed over the tunnel).</p>
          <div class="grid">
            <div class="stat"><div class="label">Public MCP URL</div><div class="val">${escapeHtml(auth.mcpResourceUrl)}</div></div>
            <div class="stat"><div class="label">Local Admin URL</div><div class="val">${escapeHtml(getLocalUrl())}</div></div>
            <div class="stat"><div class="label">OAuth Clients</div><div class="val">${stats.clients}</div></div>
            <div class="stat"><div class="label">Active Tokens</div><div class="val">${stats.activeAccessTokens} access / ${stats.activeRefreshTokens} refresh</div></div>
            <div class="stat"><div class="label">Screenshot Inbox</div><div class="val">${items.length} item(s)</div></div>
            <div class="stat"><div class="label">Vault Root</div><div class="val">${escapeHtml(vault.root)}</div></div>
          </div>
        </div>
        <div class="card">
          <h2>Quick Actions</h2>
          <div class="actions">
            <a class="btn btn-primary" href="/upload">Upload Screenshot to Inbox</a>
            <a class="btn" href="/inbox">View Inbox (${items.length})</a>
          </div>
          <p class="muted" style="margin-top:14px;">To revoke all OAuth tokens from PowerShell while running, run: <code class="mono">npm run revoke</code> (or <code class="mono">npm run revoke -- --offline</code> when stopped).</p>
        </div>`
      return sendHtml(res, 200, pageShell('Dashboard', body))
    }

    // GET /upload
    if (pathname === '/upload' && req.method === 'GET') {
      const nonce = randomToken(16)
      const csrfToken = issuePageToken()
      const body = `
        <div class="card">
          <h1>Screenshot Upload Inbox</h1>
          <p class="muted">Drop, choose, or paste (Ctrl+V) a PNG, JPEG, GIF, or WebP screenshot (max 10 MB). ChatGPT can then list it via <code>image_inbox</code> and insert it into any note using its <code>inbox_id</code>.</p>
          <div id="dropzone" class="dropzone" tabindex="0">
            <strong>Drag &amp; drop an image here</strong>, click to choose a file, or press <strong>Ctrl+V</strong> to paste a screenshot.
            <input id="fileInput" type="file" accept="image/png,image/jpeg,image/gif,image/webp" style="display:none">
          </div>
          <div id="status" style="margin-top:14px;"></div>
        </div>
        <div class="card">
          <h2>Inbox Items</h2>
          <div id="list" class="muted">Loading…</div>
        </div>
        <script nonce="${escapeHtml(nonce)}">
        (function(){
          const csrfToken = ${JSON.stringify(csrfToken)};
          const dz = document.getElementById('dropzone');
          const input = document.getElementById('fileInput');
          const status = document.getElementById('status');
          const list = document.getElementById('list');

          function el(tag, props, children) {
            const node = document.createElement(tag);
            if (props) Object.assign(node, props);
            if (children) children.forEach(c => node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c));
            return node;
          }

          async function refresh() {
            const r = await fetch('/inbox', { headers: { 'Accept': 'application/json' } });
            const data = await r.json();
            list.innerHTML = '';
            if (!data.items || !data.items.length) {
              list.textContent = 'No uploaded screenshots in inbox.';
              return;
            }
            data.items.forEach(item => {
              const row = el('div', { className: 'inbox-row' });
              const img = el('img', { className: 'thumb', src: '/inbox/' + encodeURIComponent(item.id) + '/file', alt: item.name });
              const info = el('div', { className: 'grow' }, [
                el('div', {}, [el('strong', {}, [item.name]), ' · ' + Math.round(item.size/1024*10)/10 + ' KB']),
                el('div', { className: 'muted mono' }, ['inbox_id: ' + item.id]),
                el('div', { className: 'muted' }, ['Say to ChatGPT: "Insert inbox image ' + item.id + ' into <note>"'])
              ]);
              const del = el('button', { textContent: 'Remove' });
              del.onclick = async () => {
                await fetch('/inbox/' + encodeURIComponent(item.id) + '/delete', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
                  body: JSON.stringify({ csrf: csrfToken })
                });
                refresh();
              };
              row.appendChild(img); row.appendChild(info); row.appendChild(del);
              list.appendChild(row);
            });
          }

          async function uploadFile(file) {
            status.textContent = 'Uploading ' + file.name + '…';
            const reader = new FileReader();
            reader.onload = async () => {
              try {
                const res = await fetch('/upload', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
                  body: JSON.stringify({ name: file.name || 'screenshot.png', base64: reader.result, csrf: csrfToken })
                });
                const json = await res.json();
                if (!res.ok) {
                  status.innerHTML = '';
                  status.appendChild(el('div', { className: 'warn' }, [json.error || 'Upload failed']));
                  return;
                }
                status.innerHTML = '';
                status.appendChild(el('div', { className: 'stat' }, [
                  el('div', { className: 'label' }, ['Uploaded — Ready for ChatGPT']),
                  el('div', { className: 'val' }, ['inbox_id: ' + json.id]),
                  el('div', { className: 'muted' }, ['Tell ChatGPT: "Insert screenshot ' + json.id + ' into my note"'])
                ]));
                refresh();
              } catch (e) {
                status.textContent = 'Upload error: ' + e.message;
              }
            };
            reader.readAsDataURL(file);
          }

          dz.addEventListener('click', () => input.click());
          input.addEventListener('change', () => { if (input.files[0]) uploadFile(input.files[0]); });
          dz.addEventListener('dragover', e => { e.preventDefault(); dz.classList.add('drag'); });
          dz.addEventListener('dragleave', () => dz.classList.remove('drag'));
          dz.addEventListener('drop', e => {
            e.preventDefault(); dz.classList.remove('drag');
            if (e.dataTransfer.files[0]) uploadFile(e.dataTransfer.files[0]);
          });
          document.addEventListener('paste', e => {
            const items = (e.clipboardData || {}).items || [];
            for (const it of items) {
              if (it.type && it.type.startsWith('image/')) {
                const f = it.getAsFile();
                if (f) uploadFile(f);
                break;
              }
            }
          });
          refresh();
        })();
        </script>`
      return sendHtml(res, 200, pageShell('Upload Screenshot', body, nonce), nonce)
    }

    // POST /upload (accepts application/json OR multipart/form-data; requires exact local origin + page CSRF token)
    if (pathname === '/upload' && req.method === 'POST') {
      if (!mutationAllowed(req)) {
        return sendJson(res, 403, { error: 'Cross-origin or cross-site upload rejected' })
      }
      const ctype = (req.headers['content-type'] || '').toLowerCase()
      try {
        const buf = await readBodyBuffer(req, MAX_REQUEST_BYTES)
        let item
        if (ctype.includes('application/json')) {
          let payload
          try {
            payload = JSON.parse(buf.toString('utf8'))
          } catch {
            return sendJson(res, 400, { error: 'Invalid JSON' })
          }
          if (!verifyPageToken(tokenFromRequest(req, payload))) {
            return sendJson(res, 403, { error: 'Invalid or missing CSRF token. Reload the upload page and try again.' })
          }
          if (!payload?.base64 || typeof payload.base64 !== 'string') {
            return sendJson(res, 400, { error: 'Missing base64 image field' })
          }
          item = await inbox.add({ name: payload.name || 'screenshot.png', base64: payload.base64 })
        } else if (ctype.includes('multipart/form-data')) {
          const file = parseMultipartFile(buf, req.headers['content-type'])
          if (!verifyPageToken(tokenFromRequest(req, file.fields))) {
            return sendJson(res, 403, { error: 'Invalid or missing CSRF token. Reload the upload page and try again.' })
          }
          item = await inbox.add({ name: file.name, buffer: file.buffer })
        } else {
          return sendJson(res, 415, { error: 'Content-Type must be application/json or multipart/form-data' })
        }
        return sendJson(res, 201, item)
      } catch (err) {
        const status = err.message === 'Request too large' ? 413 : 400
        return sendJson(res, status, { error: err.message })
      }
    }

    // GET /inbox
    if (pathname === '/inbox' && req.method === 'GET') {
      const items = await inbox.list()
      if ((req.headers.accept || '').includes('application/json')) {
        return sendJson(res, 200, { items })
      }
      const csrfToken = issuePageToken()
      const rows = items.length === 0
        ? '<p class="muted">No screenshots in inbox. <a href="/upload" style="color:#60a5fa;">Upload one here</a>.</p>'
        : items
            .map(
              (i) => `<div class="inbox-row">
                <img class="thumb" src="/inbox/${encodeURIComponent(i.id)}/file" alt="${escapeHtml(i.name)}">
                <div class="grow">
                  <div><strong>${escapeHtml(i.name)}</strong> · ${escapeHtml(String(i.size))} bytes</div>
                  <div class="muted mono">inbox_id: ${escapeHtml(i.id)}</div>
                  <div class="muted mono">sha256: ${escapeHtml(i.sha256.slice(0, 24))}… · ${escapeHtml(i.createdAt)}</div>
                </div>
                <form method="POST" action="/inbox/${encodeURIComponent(i.id)}/delete">
                  <input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">
                  <button type="submit">Remove</button>
                </form>
              </div>`,
            )
            .join('')
      const body = `<div class="card"><h1>Screenshot Inbox (${items.length})</h1>${rows}<div class="actions"><a class="btn btn-primary" href="/upload">Upload Screenshot</a></div></div>`
      return sendHtml(res, 200, pageShell('Inbox', body))
    }

    // GET /inbox/:id/file
    const fileMatch = /^\/inbox\/([a-f0-9-]+)\/file$/i.exec(pathname)
    if (fileMatch && req.method === 'GET') {
      try {
        const { meta, bytes } = await inbox.readBytes(fileMatch[1])
        res.writeHead(200, {
          'content-type': meta.mimeType,
          'content-length': bytes.length,
          ...SECURITY_HEADERS,
        })
        return res.end(bytes)
      } catch {
        return sendJson(res, 404, { error: 'Inbox image not found' })
      }
    }

    // POST /inbox/:id/delete (requires exact local origin + page CSRF token via header or body field)
    const delMatch = /^\/inbox\/([a-f0-9-]+)\/delete$/i.exec(pathname)
    if (delMatch && req.method === 'POST') {
      if (!mutationAllowed(req)) return sendJson(res, 403, { error: 'Cross-origin or cross-site request rejected' })
      let params = {}
      try {
        const buf = await readBodyBuffer(req, 64_000)
        if (buf.length > 0) {
          const ctype = (req.headers['content-type'] || '').toLowerCase()
          if (ctype.includes('application/json')) {
            params = JSON.parse(buf.toString('utf8'))
            if (!params || typeof params !== 'object' || Array.isArray(params)) {
              return sendJson(res, 400, { error: 'Invalid JSON body' })
            }
          } else {
            params = parseFormUrlEncoded(buf)
          }
        }
      } catch {
        return sendJson(res, 400, { error: 'Invalid request body' })
      }
      if (!verifyPageToken(tokenFromRequest(req, params))) {
        return sendJson(res, 403, { error: 'Invalid or missing CSRF token. Reload the inbox page and try again.' })
      }
      await inbox.remove(delMatch[1])
      if ((req.headers['content-type'] || '').includes('application/json')) {
        return sendJson(res, 200, { removed: true, id: delMatch[1] })
      }
      res.writeHead(302, { location: '/inbox', ...SECURITY_HEADERS })
      return res.end()
    }


    return sendJson(res, 404, { error: 'Not found' })
  }
}
