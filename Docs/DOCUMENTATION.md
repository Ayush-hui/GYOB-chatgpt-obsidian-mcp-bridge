# GYOB — Obsidian Bridge Documentation

**GYOB** is a bridge that connects ChatGPT Web to your local Obsidian vault on Windows. **Obsidian Bridge** is the project name. **GYOB** is the brand name, and the name you use in chat.

Everything about GYOB is in one place: what it is, how to set it up, how to use it, how it is built, and what has been verified.

- New here? Read [01 · Overview](#overview) and [04 · Quick start](#quick-start).
- Looking for a command or setting? See [07 · Setup and configuration reference](#setup-reference).
- Want the product requirements? See [PRD.md](PRD.md).
- Project home: [README.md](../README.md).

**Contents**

1. [Overview](#overview)
2. [Current status](#status)
3. [What you need](#requirements)
4. [Quick start](#quick-start)
5. [Connect ChatGPT](#connect)
6. [Use it](#daily-use)
7. [Setup and configuration reference](#setup-reference)
8. [Security and privacy](#security)
9. [Tools reference](#tools)
10. [Workflows in depth](#workflows)
11. [Fix a problem](#troubleshooting)
12. [Project layout](#project)
13. [Verification and PRD coverage](#verification)

---

<a id="overview"></a>

## 01 · Overview

**GYOB** is a bridge that connects ChatGPT Web to your local Obsidian vault. The project is called **Obsidian Bridge**. GYOB is its brand name.

Ask ChatGPT to find your notes, sort questions, link formulas or add a screenshot. ChatGPT reads and plans. GYOB applies the changes to your vault.

**One chat, one plan.** Ask GYOB to sort questions, link formulas or turn revision notes into tables. Review the changes in chat. No extra write approval on the dashboard.

**How it works:**

```
ChatGPT Web → HTTPS tunnel → Bridge on 127.0.0.1:8765 → your Obsidian vault
```

- ChatGPT Web is the client. It decides what to read and what to write.
- The bridge is a small local Node.js server. It exposes 19 tools and enforces safety rules.
- The tunnel gives ChatGPT Web a secure HTTPS address. The bridge itself only listens on your PC.
- Your vault stays the source of truth. Notes are plain Markdown.

**At a glance**

| Item | Value |
|---|---|
| Name | GYOB (Obsidian Bridge) |
| What it is | A bridge from ChatGPT Web to your local Obsidian vault |
| Runs on | Windows with Node.js 22 or newer |
| Dependencies | None. No npm packages are needed at runtime. |
| ChatGPT side | ChatGPT Web custom MCP server, OAuth login |
| Vault scope | One vault only |
| Tools | 19 (8 read-only, 11 write) |
| Automated tests | 54 passing |
| Version | 1.0.0 |

---

<a id="status"></a>

## 02 · Current status

**Status:** Working and tested locally. Automated suite passes. Live ChatGPT check was done on the previous release, not on this one.

| Area | Status |
|---|---|
| Automated tests | **54 tests, 54 passed, 0 failed** on Windows, Node.js `v26.15.1` |
| Live ChatGPT Web check | Verified on Dec 27, 2026 with the previous release (15 tools, per-write approval page) |
| Current build live check | Not done yet. Current build adds grouped edits, 19 tools and inline images by default. |
| Bridge right now | Stopped. All OAuth clients and tokens were revoked. |
| Legacy `rust/` folder | Unused prototype. Not built, tested or connected. |

### Automated tests

Run on Dec 30, 2026 with `npm test` (`node --test test/*.test.js`). The suite uses real files and real HTTP requests in temporary folders. It never touches your live vault.

| Test file | Tests | What it covers |
|---|---|---|
| `test/auth.test.js` | 4 | OAuth server, client allowlist, PKCE, loopback sign-in redirect, token expiry, caps, concurrent state saves |
| `test/bridge.test.js` | 4 | Core vault tools, version checks, search, move and link repair, merge archive, Windows path safety |
| `test/links.test.js` | 3 | Link parsing, resolution, analysis, rewriting and code-block immunity |
| `test/mcp-and-admin.test.js` | 10 | MCP protocol, 401 challenges, local admin checks, inbox, OAuth routes, rate limits, proxy blocking, GYOB instructions |
| `test/multiprocess.test.js` | 1 | Two bridge instances writing safely in order |
| `test/recovery.test.js` | 1 | Dead-process lock recovery, live-owner protection, orphan lock grace period |
| `test/reviewer-regressions.test.js` | 10 | Security headers, redirect and tunnel URL checks, client IP, inbox files, complex links, code and math protection, tags, stale previews, rollback, merge isolation |
| `test/scripts.test.js` | 6 | Doctor exit codes, offline and online revoke, URL change warnings, tunnel failure, settings precedence, setup and config recovery |
| `test/setup-config.test.js` | 4 | Setup flags, saved vault and port, CLI overrides, corrupt settings recovery, revoke with saved settings |
| `test/vault-hardening.test.js` | 11 | Merge paths, folder casing, Markdown link edge cases, atomic edits and rollback, search, `.MD` notes, LaTeX, Windows names, lock recovery, image checks |
| **Total** | **54** | **54 passed, 0 failed, 0 skipped** |

### Live check (Dec 27, 2026, previous release)

A real ChatGPT Web connector was used over a Cloudflare quick tunnel with real Obsidian desktop:

- OAuth sign-in from ChatGPT Web to the local consent page worked.
- `GYOB it` created a note after chat review and an approval step, and saved the user-edited text byte for byte.
- A screenshot uploaded through the local upload page was added to a note and rendered in Obsidian.
- Obsidian rendered the notes: 8 math elements plus one image in one note, 18 math elements in the other.
- Requests with a missing or bad token got `401` on both local and public `/mcp`.
- Revoking tokens made the saved token fail with `401 invalid_token`.
- The bridge was stopped. No temp or backup files were left in the vault.

The current build changed how writes work: local OAuth sign-in grants access, ChatGPT shows one plan in chat, and approved requests run right away without a per-write local approval page. That workflow is covered by the automated suite above, but has not yet been checked against a live ChatGPT connector.

### Current runtime state

- The bridge is **stopped**.
- `auth-state.json` holds 0 clients, 0 codes, 0 access tokens, 0 refresh tokens.
- The old ChatGPT connector points to a stopped quick-tunnel URL.
- To use it again, run `npm start`, copy the new Public MCP URL, and reconnect in ChatGPT.

### Known limits

- External Obsidian editors do not honor the bridge's `.obsidian-bridge-write-lock`.
- Multi-PC, network-folder and external-editor concurrent writes are not tested.
- Live fault injection (disk full, antivirus lock mid-write) was not run. Automated tests cover those paths.
- Quick-tunnel links change on every restart. Use a named Cloudflare tunnel with `--public-url` for one stable link.
- The legacy `rust/` folder is unused and untested.
- Ordinary edits do not create automatic backups. Keep your own backups.

---

<a id="requirements"></a>

## 03 · What you need

1. **Obsidian** with one vault. Use a test vault first.
2. **Node.js 22 or newer** (LTS). No `npm install` is needed.
3. **Cloudflare Tunnel** (`cloudflared`) for a public HTTPS link.
4. **ChatGPT Web** with access to custom MCP servers. Developer mode may be needed under **Settings → Apps → Advanced settings**.
5. Optional: your own domain if you want the same public link after each restart.

**Install Cloudflare Tunnel** in PowerShell:

```powershell
winget install --id Cloudflare.cloudflared -e
```

---

<a id="quick-start"></a>

## 04 · Quick start

Unzip the project. Open the folder that has **package.json**. Type **powershell** in the File Explorer address bar and press **Enter**.

Run one line at a time.

```powershell
node --version
npm run setup -- --quick-tunnel
npm run doctor
npm start
```

**Step 1: Check Node.** You should see `v22` or higher.

**Step 2: Save your settings.** `setup` asks you to choose a vault, or pass its full path:

```powershell
npm run setup -- --vault "D:\Notes\My Vault" --quick-tunnel
npm run doctor
```

Check the **Vault** line. This saves your settings once. Later, `npm start` needs no environment variables.

**Step 3: Check your setup.** When you see **All doctor checks passed**, run:

```powershell
npm start
```

**Step 4: Start GYOB.** Copy the **Public MCP URL**, including `/mcp`. Keep PowerShell open and your PC awake.

> **Already running?** Open your [dashboard](http://127.0.0.1:8765/), copy the **Public MCP URL** and connect ChatGPT. Start only one copy.

**Step 5: Connect ChatGPT** — see [05 · Connect ChatGPT](#connect).

---

<a id="connect"></a>

## 05 · Connect ChatGPT

On the same PC, open **ChatGPT Web → Settings → Apps**. Turn on **Developer mode** under **Advanced settings** if needed.

Choose **Create app** or **Add custom MCP server**.

| Field | Enter |
|---|---|
| Name | GYOB |
| Server URL | Your **Public MCP URL** (ends with `/mcp`) |
| Authentication | OAuth |

Click **Connect**.

1. ChatGPT opens the bridge's `/authorize` page.
2. The bridge checks the request and sends your browser to the local-only page `http://127.0.0.1:8765/oauth/authorize?request=...`.
3. Check the app name, address and scope on that page.
4. Click **Authorize**. Approve only a login you started.

**What access does this give?**

A connected app can read, edit and delete notes. GYOB runs signed-in requests immediately. Chat review is an instruction to ChatGPT. ChatGPT may also ask you to confirm a tool call.

**Check the connection.** Open a new chat, select **GYOB** from the tools menu and ask:

> List my top-level files and folders. Change nothing.

Check that the names match Obsidian.

**Quick tunnel vs stable link**

- Quick tunnel (default): free, no domain. The URL changes every time you restart. Update or recreate the GYOB connector with the new link and sign in again.
- Stable link: you need your own domain and a named Cloudflare tunnel. See [Keep the same link after a restart](#stable-link).

---

<a id="daily-use"></a>

## 06 · Use it

### Try a study note

> GYOB it. Create Questions/Mean.md. Use the heading `## Question`. Find the mean of 4, 6 and 8. Show the steps and put the formula in a table.

Read the plan. Ask for changes or say **Go ahead**. Open the saved note in Obsidian.

### Keep the screenshot with the answer

1. Open [Upload](http://127.0.0.1:8765/upload) on your PC.
2. Paste or drop a PNG, JPEG, GIF or WebP image (up to 10 MB).
3. Ask in chat:

> Put my uploaded screenshot right below the line `## Question` in Questions/Mean.md.

Use the exact line once in the note. Leave out the location to add the image at the end.

**The picture lives inside the Markdown file.** Move the note and the picture goes with it. No extra PNG, attachment folder or plugin.

Want a separate file? Ask **"Save this image as a separate file beside the note."** GYOB links it in the note.

### Sort a whole folder

> GYOB it. Separate Maths and Statistics. Keep every question. Link each solution to its formula. Show me what will move before you start.

GYOB can read and edit up to 25 notes per group. If a step fails, earlier changes stay saved. Check what finished before retrying.

Deleted notes and folders go to `.gyob-trash` inside the vault. See [Recover deleted notes](#trash).

### Come back tomorrow

- **Still running?** Use the same chat app. To check your public link, open another PowerShell window in the project folder and run `npm run check`.
- **Stopped?** Run `npm start`. GYOB remembers your vault. A quick tunnel gives a new link each time. Update or recreate the **GYOB** connector with the new link and sign in again.

<a id="stable-link"></a>

### Keep the same link after a restart

You need your own domain. Set up a [named Cloudflare tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/). Point your hostname to `http://127.0.0.1:8765` and keep the tunnel running.

Stop GYOB with **Ctrl+C**. Replace both examples below.

```powershell
npm run setup -- --vault "D:\Notes\My Vault" --public-url "https://bridge.example.com"
npm start
```

Run `npm run check` in another window. Connect ChatGPT with the printed `/mcp` link. To switch back, run `npm run setup -- --quick-tunnel` and restart.

---

<a id="setup-reference"></a>

## 07 · Setup and configuration reference

### Settings file

`npm run setup` saves your choices to:

```
%LOCALAPPDATA%\obsidian-bridge\config.json
```

Saved keys: `vault`, `publicUrl`, `noTunnel`, `port`, `host`.

**Precedence:** command-line flag > environment variable > saved setting > default.

Flags and environment variables override the saved file for that run only. Run `setup` again to change the saved values.

### Setup options

```powershell
npm run setup -- [options]
```

| Option | What it does |
|---|---|
| `--vault <path>` | Vault folder. Saved as an absolute path. Without it, `setup` asks you to pick a vault. |
| `--quick-tunnel` | Use a free Cloudflare quick tunnel. Default. The URL changes on restart. |
| `--public-url <url>` | Use your own stable HTTPS link (for example a named Cloudflare tunnel). |
| `--local` | Local-only. No tunnel. ChatGPT Web cannot reach this mode. |
| `--port <num>` | Local port, 1 to 65535. Default `8765`. |
| `--host <addr>` | Loopback address only: `127.0.0.1`, `localhost` or `::1`. Default `127.0.0.1`. |
| `-h`, `--help` | Show help. |

Choose only one of `--quick-tunnel`, `--public-url` or `--local`.

Settings are stored in `%LOCALAPPDATA%\obsidian-bridge\config.json`. Command flags and environment variables override the file. To move the data folder itself, set `BRIDGE_DATA_DIR`.

### Start options

```powershell
npm start
```

The bridge loads saved settings and:

1. Listens only on a loopback address (`127.0.0.1:8765` by default). It refuses public binding.
2. Starts a quick tunnel unless a public URL or local mode is set.
3. Prints the Public MCP URL, local dashboard, upload page and OAuth details.

| Option | What it does |
|---|---|
| `--vault <path>` | Vault path. Overrides saved setting. |
| `--port <num>` | Local port. Overrides saved setting. |
| `--host <addr>` | Loopback host. Overrides saved setting. |
| `--public-url <url>` | Existing HTTPS tunnel URL. Overrides saved setting. |
| `--local` / `--no-tunnel` | Run without a tunnel. |
| `--require-tunnel` | Fail instead of falling back to local-only when `cloudflared` is missing. |
| `-h`, `--help` | Show start help. |

### Environment variables

| Variable | What it does |
|---|---|
| `OBSIDIAN_VAULT` | Vault path. |
| `PUBLIC_URL` | Stable public HTTPS URL (named tunnel). |
| `NO_TUNNEL=1` | Local-only mode. |
| `PORT` | Local port. |
| `HOST` | Loopback host. |
| `BRIDGE_DATA_DIR` | Data folder. Default `%LOCALAPPDATA%\obsidian-bridge`. |
| `CLOUDFLARED_BIN` | Full path to `cloudflared` if it is not found on `PATH`. |
| `ADMIN_TOKEN` | Admin token override. Normally saved automatically to `admin.token`. |
| `MCP_TOKEN` | Optional static bearer token (32+ characters) for local tools and tests only. Direct loopback requests only. Public tunnel requests must use OAuth 2.1. |

### Data folder

Default: `%LOCALAPPDATA%\obsidian-bridge\`

| Item | Purpose |
|---|---|
| `config.json` | Settings saved by `setup`. |
| `auth-state.json` | OAuth clients, codes and tokens. Only SHA-256 hashes are stored. |
| `admin.token` | Local admin token for revoke and admin actions. |
| `inbox/` | Screenshots waiting to be placed in notes. |
| `trash/` | Merge archives. Kept outside the live vault. |

If your tokens were issued for a different public URL (for example after a quick-tunnel restart), stop and run `npm run revoke -- --offline --clients`, then reconnect in ChatGPT.

### Commands

| Command | Purpose |
|---|---|
| `npm run setup` | Choose a vault and mode. Saves settings once. |
| `npm start` | Start the bridge and its tunnel. |
| `npm run doctor` | Check Node, vault, port, tunnel, data folder and state. Exits nonzero on failure. |
| `npm run check` | Check the running bridge's public MCP link and OAuth reachability. |
| `npm run start:local` | Run on this PC only. ChatGPT Web cannot reach this mode. |
| `npm test` | Run all 54 automated checks in temporary folders. |
| `npm run revoke` | End all bridge sessions while running. Add `-- --clients` to remove registered apps too. |
| `npm run revoke -- --offline` | Revoke while stopped. Add `--clients` to clear registered apps. Same as `node scripts/revoke.js --offline`. |
| `npm run setup -- --help` | See setup options. |

Press **Ctrl+C** in the bridge terminal to stop it. Keep admin tokens, OAuth URLs and the data folder private. Never forward the local dashboard directly to the internet.

### Doctor checks

`npm run doctor` reports:

- Node version and platform
- Local port status
- Vault path
- Tunnel mode and `cloudflared` location
- Data folder
- Counts of OAuth state, inbox items and trash archives

It does not print secrets or note content. It exits `0` and prints **All doctor checks passed.** only when all checks pass. It exits nonzero when:

- Node.js is older than 22
- The vault is unset, missing or not a folder
- `PUBLIC_URL` is set but is not a valid `http(s)` URL
- `HOST` is not a loopback address, or `PUBLIC_URL` is plain HTTP for a non-loopback host
- `cloudflared` is missing and neither `PUBLIC_URL` nor `--local` is set

`doctor` checks local setup only. It does not prove the tunnel is reachable or that ChatGPT can finish OAuth. Use `npm run check` for the running bridge.

### `npm run check`

Run this in another PowerShell window while the bridge runs. It reads the OAuth discovery URL from the local bridge, confirms the public link points to HTTPS `/mcp`, and confirms the public link returns an OAuth challenge. If it fails, wait a minute and retry.

---

<a id="security"></a>

## 08 · Security and privacy

### Access in plain words

- Only one vault is reachable: the folder you chose in setup.
- ChatGPT Web reaches the bridge through an HTTPS tunnel.
- Every request needs OAuth. The local dashboard, upload page and consent page only work from your PC.
- A signed-in app can read, edit and delete notes. Review plans in chat.
- You can revoke access at any time.

### OAuth 2.1

- Dynamic Client Registration (`POST /register`) accepts public clients with an allowlisted redirect: ChatGPT and OpenAI addresses, or loopback.
- Loopback redirects still need your local approval.
- PKCE `S256` is required.
- Authorization codes last 5 minutes and work once.
- Access tokens last 1 hour.
- Refresh tokens last 30 days and rotate on use. Reusing an old refresh token revokes the whole family.
- Authorization requests expire after 10 minutes. Expired local links return `410`; already-used requests return `409`.
- The optional `resource` value is checked against `PUBLIC_URL` and bound to the token.
- The `iss` value is echoed on success and error redirects (RFC 9207).
- Discovery metadata is served at `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server` and `/.well-known/openid-configuration`.
- Pending state lives in `auth-state.json` and stores only SHA-256 hashes of codes, tokens and the admin token.

**Rate limits and caps**

| Limit | Value |
|---|---|
| Public `/register` | 30 requests per minute per IP (default), `429` with `retry-after` |
| Public `/authorize` | 60 requests per minute per IP (default), `429` with `retry-after` |
| Redirect URIs per client | 10 |
| Registered clients | 100. Unused clients are evicted first. |
| Pending authorization requests | 200. Returns `503` when full. |

Direct loopback admin requests are exempt.

### Local-only pages

These routes require a direct local request:

- Dashboard `/`
- Screenshot upload `/upload`
- Inbox `/inbox`
- OAuth consent `/oauth/authorize`
- Revoke all `/admin/revoke-all`
- Local inbox file and delete actions

They reject proxy-forwarding headers (`cf-ray`, `cf-connecting-ip`, `x-forwarded-for`) and non-loopback `Host` headers. The public `/authorize` page only redirects to the local consent page. Public `POST /authorize` returns `405`.

Mutating admin pages check the exact local origin, same-origin `Sec-Fetch-Site` when the browser sends it, and a per-page CSRF token. HTML pages send `Referrer-Policy: same-origin`. Consent pages allow form posts only to the registered redirect origin (CSP `form-action`).

### MCP endpoint

- `POST /mcp` supports protocol versions `2025-06-18` and `2025-03-26`.
- Requests without a valid token get `401` with `WWW-Authenticate` and `resource_metadata`.
- A missing token does not reveal error details. A bad token returns `error="invalid_token"`.
- Tool list and instructions include the real local URL at runtime.

### Vault boundary and path safety

Only paths inside your chosen vault are accepted. Paths are vault-relative with forward slashes. The bridge rejects:

- `..`, `.`, absolute paths, backslashes
- Hidden files and folders
- `:` or alternate data streams
- Control characters and invalid Windows characters
- Trailing dots or spaces
- Reserved device names: `CON`, `PRN`, `AUX`, `NUL`, `COM0`–`COM9`, `LPT0`–`LPT9`
- Symlink and junction escapes
- Merge archives placed inside the live vault

Folder checks are case-insensitive on Windows.

### Safe writes and concurrency

- Every edit uses a SHA-256 version check. A stale version fails with a conflict instead of overwriting newer work.
- Writes are atomic with rollback. Failed writes leave no temp files or partial notes.
- A cross-process lock named `.obsidian-bridge-write-lock` serializes writes from multiple bridge instances. Dead locks and old orphan locks recover safely; a fresh lock is never overwritten.
- Moves, link rewrites, merges and image inserts roll back on failure.
- Search, preview and other read tools never change the vault.
- No automatic previous-version backups are made for ordinary edits. Keep your own backups.

### Delete and merge safety

- `delete` moves items to `.gyob-trash` inside the vault. It does not erase them.
- A nonempty folder needs `recursive: true` and a version from `inventory` with `review_delete: true` after every needed move.
- `merge` keeps all source content, archives the source outside the live vault and never silently drops content.
- Deletion does not repair links. The plan in chat should cover links.

### Logging

The bridge does not log note contents, images, tokens or secrets. Logs hold route, status, timing and tool names.

### Revoking access

- While running: `npm run revoke` (add `-- --clients` to remove registered apps too).
- While stopped: `npm run revoke -- --offline` (add `--clients` to remove registered apps too).
- Stopping the bridge with **Ctrl+C** also stops its tunnel process.
- If tokens belong to an old public URL, revoke with `--offline --clients` and reconnect.

---

<a id="tools"></a>

## 09 · Tools reference

ChatGPT calls these tools through `/mcp`. All paths are vault-relative with forward slashes. All write tools return `verified` after reading the result back.

### Read-only tools (8)

| Tool | What it does | Main arguments |
|---|---|---|
| `inventory` | List every visible path with type and size. Recursive. | `folder`, `offset`, `limit` (1–1000, default 500), `review_delete` |
| `read_many` | Read up to 25 notes with versions, up to 2 MB total. | `paths` (1–25) |
| `list` | List files and folders in one folder. Skips hidden files and symlinks. | `folder` (optional) |
| `read` | Read one note. Returns text, SHA-256 version, size, frontmatter and tags. | `path` |
| `search` | Search text, filename, path, frontmatter and tags with line numbers. | `query`, `folder`, `limit` (1–200, default 50) |
| `links` | Analyze links: outgoing, backlinks, unresolved and ambiguous. | `path`, `folder` (optional) |
| `preview` | Show a line diff, conflict check and link check for a create or update. Zero changes. | `path`, `content`, `expected_version` (optional) |
| `image_inbox` | List uploaded screenshots with their `inbox_id`. | none |

**Search filters:** `tag:foo`, `meta:key=value`, `name:foo`, `path:foo`. Folder filters are case-insensitive.

### Write tools (11)

| Tool | What it does | Main arguments |
|---|---|---|
| `batch` | Run 1–25 write tools in order. Stops at the first failure. | `operations` |
| `delete` | Move a note or folder to hidden `.gyob-trash`. | `path`, `expected_version`, `recursive` |
| `create` | Create a new note. Same-content retry is safe. Different existing content is rejected. | `path`, `content` |
| `update` | Replace a note. | `path`, `content`, `expected_version` |
| `patch` | Replace one exact span that appears once. | `path`, `find`, `replacement`, `expected_version` |
| `append` | Add Markdown at the end of a note. | `path`, `content`, `expected_version`, `separator` (default blank line) |
| `mkdir` | Create a folder. | `path` |
| `move` | Move or rename a note, attachment or folder and repair links. | `from`, `to` |
| `link` | Append a wiki link `[[target#subpath\|alias]]` once. | `note`, `target`, `expected_version`, `subpath`, `alias` |
| `image` | Embed an image in a note from the inbox or base64. Inline by default. | `note`, `expected_version`, `inbox_id`, `base64`, `storage`, `name`, `insert_after` |
| `merge` | Merge a duplicate note into a target, rewrite inbound links and archive the source. | `source`, `target`, `expected_version_source`, `expected_version_target` |

### Versions

- `read`, `read_many`, `create`, `update`, `patch`, `append`, `link`, `image`, `move` and `merge` results include SHA-256 versions.
- Pass the exact `expected_version` from a read or previous verified step.
- Any change in between causes a version conflict. Read again before retrying.
- `preview` also accepts a version and reports a conflict it finds.

### Batches

- `batch` runs write tools one at a time, in order. Each step locks separately.
- Maximum 25 operations.
- For consecutive edits to the same note, set `expected_version` to `"$previous"`.
- After a `move`, use `"$move:<index>"` to get the verified version of a path affected by the move at that zero-based batch index.
- A missing path, wrong index or intervening change stops the batch.
- On error, the result gives the failed index, the completed steps and the skipped count.
- Earlier verified changes stay saved. Check affected paths before continuing. Never replay completed steps.

### Delete rules

- Notes need `expected_version`.
- Empty folders need no version.
- Nonempty folders need `recursive: true` and `expected_version` from a completed `inventory` review with `review_delete: true`.
- Review every page of `inventory(folder, review_delete: true)` with one consistent version. If the version changes, review again.
- The version covers the whole folder: notes, attachments, names and empty folders.
- Hidden entries, symlinks and hard-linked files block recursive deletion.
- Deletion does not repair links.

### Image details

- Accepted formats: PNG, JPEG, GIF, WebP. Maximum 10 MB per image.
- Default storage is **inline**. The bytes live inside the Markdown file as a data URL. This also applies inside batches.
- Inline references appear as compact `gyob-image:` lines in the note. Keep each reference and its Markdown image wrapper when editing.
- `storage: "file"` writes a separate file beside the note and links it.
- A filename alone never selects file mode. Use `storage: "file"`.
- In file mode, if `name` is missing or blank, the bridge names the file `<note folder>/<note name>-screenshot[-N].<ext>`.
- A duplicate filename elsewhere gets a numeric suffix. Use the returned asset path.
- `insert_after` is a unique complete line outside frontmatter, code, math and comments. Omit it to add the image at the end.
- Source mode shows the long inline text. Use Live Preview or Reading View to see the picture.
- The inbox item is removed only after a successful write.

### Size limits

| Limit | Value |
|---|---|
| One image | 10 MB |
| Note text with short image references | 2 MB |
| Whole note with embedded images | 16 MB |
| `read_many` total | 2 MB and 25 notes |
| `batch` operations | 25 |
| `inventory` page | 500 entries default, 1,000 maximum |

If a note gets too big, split it or save the next image as a separate file. Existing image files stay as they are.

### Merge rules

- Source and target must both be version-checked.
- Same-file merge is rejected, regardless of casing.
- All source content is appended to the target with a merge marker. Nothing is silently deleted.
- Relative links and images in the source are rebased to the target folder.
- Links across the vault that point to the source are rewritten to the target.
- The source note and a `manifest.json` are archived under `%LOCALAPPDATA%\obsidian-bridge\trash\<timestamp>-<id>\`.
- The archive is outside the live vault. The source note leaves the vault.

---

<a id="workflows"></a>

## 10 · Workflows in depth

### GYOB it

Write **GYOB it** at the start of a request. It tells ChatGPT to use this connector and follow the review-first flow:

1. Inspect with `inventory` and `read_many` once per group. Reuse results.
2. Show one plan in chat: paths, proposed structure, exact text or diffs, and any deletions.
3. Wait for your review, edits and approval.
4. Run the approved edits, usually in one `batch`.
5. Report verified results only. If something fails, stop and inspect.

Chat review depends on the ChatGPT client following the connector instructions. ChatGPT may also ask you to confirm a tool call.

### Read before edit

- `inventory` returns every visible path, recursively, with size and type. Page with `next_offset` until it is `null`.
- `read_many` reads up to 25 notes and 2 MB in one call. Continue with `remaining` paths.
- `search` is for missing context only: content, filename, path, frontmatter and tags.
- `preview` shows the exact change with zero filesystem changes.

### Grouped edits

- Send `batch` with up to 25 ordered operations, for example `{"operations":[{"tool":"mkdir","arguments":{"path":"Exam Practice"}}]}`.
- Each operation uses the same arguments as the standalone tool.
- Results include the failed index and skipped count on error. Earlier changes stay.
- Check `affectedNotes` after a `move`, then use `"$move:<index>"` where its version is needed.

### Keep existing content

- Preserve prior content and pass exact versions.
- Keep existing images with their notes.
- Check inbound links before a move or delete.
- Move needed items first, then delete.
- Use `link` or `move` rather than rewriting links by hand.

<a id="trash"></a>

### Recover deleted notes

Deleted notes and folders go to the hidden vault folder `.gyob-trash` inside the vault.

1. Open `.gyob-trash/<trashId>/` inside the vault.
2. Read the original path in `manifest.json`.
3. Check the destination is free.
4. Move `payload` back under the original name, including its extension.

The trash stays on disk until you remove it. Deletion leaves inbound links unchanged.

### Merge archive

Merges keep the source note outside the live vault under `%LOCALAPPDATA%\obsidian-bridge\trash\<timestamp>-<id>\` with a `manifest.json`. `npm run doctor` shows the count of trash archives. Keep or remove them yourself.

### Screenshot inbox

1. Open `http://127.0.0.1:8765/upload` on your PC.
2. Drag and drop, choose, or paste (`Ctrl+V`) a PNG, JPEG, GIF or WebP image up to 10 MB.
3. Copy the shown `inbox_id`, or ask ChatGPT to call `image_inbox`.
4. Ask GYOB to insert the image into a note.

The upload page requires its CSRF token, exact local origin and same-origin `Sec-Fetch-Site` when the browser sends it. Deleting an inbox item also requires those checks. The inbox item is removed only after a successful note write.

---

<a id="troubleshooting"></a>

## 11 · Fix a problem

| What you see | What to do |
|---|---|
| PowerShell blocks npm scripts | Use `npm.cmd` in place of `npm`. |
| Cannot find package.json | Open PowerShell in the extracted bridge folder. |
| Port 8765 in use | Check the [dashboard](http://127.0.0.1:8765/) first. If it shows your vault, reuse it. |
| Local dashboard will not open | Check the terminal for the actual port. If stopped, run `npm run doctor` and then `npm start`. |
| Link missing or host unknown | Wait a minute and run `npm run check`. Compare the entire link with ChatGPT. Check Cloudflare and internet access if it still fails. |
| Wrong vault or mode | Check `%LOCALAPPDATA%\obsidian-bridge\config.json`. Run `npm run setup`, or override with a flag or environment variable. |
| Create app is missing | Check Developer mode, your plan and workspace permissions. |
| Login fails | Reconnect from ChatGPT on the bridge PC. Check the current URL and approve the new login. |
| Note did not change | Inspect the failed step and read the current version before continuing. Keep completed edits. |
| Bridge says persisted tokens belong to a different public URL | Stop and run `npm run revoke -- --offline --clients`, then reconnect in ChatGPT. |
| Token suddenly returns `401 invalid_token` | The session was revoked or expired. Reconnect in ChatGPT. |
| Quick-tunnel link stopped working after restart | Quick-tunnel links change on every restart. Send the new link to ChatGPT again, or switch to a named tunnel with `--public-url`. |
| Doctor fails on missing cloudflared | Install Cloudflare Tunnel, or set `CLOUDFLARED_BIN`, or use `--local` / `--public-url`. |
| A note is too big for another image | Split the note or save the image as a separate file with `storage: "file"`. |
| A moved note left old links | Check with `links`. Use `move` for notes and folders so links are repaired. |
| Deleted a note by mistake | Restore it from `.gyob-trash` inside the vault. See [Recover deleted notes](#trash). |
| Two bridges fight over the vault | Start only one copy. Writes are locked and ordered, but one bridge is simpler. |

**Safety reminders:** Keep admin tokens, OAuth URLs and the bridge data folder private. Never forward the local dashboard directly to the internet.

---

<a id="project"></a>

## 12 · Project layout

| Path | What it is |
|---|---|
| `src/` | Bridge source. ESM, Node.js 22+, zero runtime packages. |
| `src/server.js` | HTTP server, MCP endpoint, 19 tools, OAuth routes, 401 challenges, rate limits. |
| `src/auth.js` | OAuth 2.1 server: discovery, client registration, PKCE, tokens, state. |
| `src/admin.js` | Local dashboard, screenshot upload, inbox pages, local OAuth consent page. |
| `src/vault.js` | Vault engine: safe paths, reads, search, writes, versions, locks, move, merge, delete, images. |
| `src/links.js` | Obsidian link parser, analyzer and rewriter. |
| `src/inbox.js` | Screenshot inbox: format checks, size checks, storage, cleanup. |
| `src/config.js` | Defaults, limits, data folder, secure file writes, rate limiter, tunnel helpers. |
| `src/cli.js` | Startup: loads settings, checks tunnel, prints URLs. |
| `src/settings.js` | Reads and writes `config.json`. |
| `scripts/setup.js` | Saves vault and mode once. |
| `scripts/doctor.js` | Setup and state checks with exit codes. |
| `scripts/check.js` | Checks the running bridge's public link and OAuth discovery. |
| `scripts/revoke.js` | Online and offline token revocation. |
| `test/` | 10 test files, 54 automated tests. |
| `Docs/DOCUMENTATION.md` | This file. |
| `Docs/PRD.md` | Product Requirements Document with current status. |
| `Docs/Architecture.excalidraw` | Architecture drawing (Excalidraw). |
| `rust/` | Unused legacy prototype. Not built, tested or connected to the Node bridge. |
| `assets/` | Logo and badges for the root README. |

There are no npm runtime dependencies. Node.js 22 or newer is the only runtime requirement.

---

<a id="verification"></a>

## 13 · Verification and PRD coverage

### What is verified now

- **Automated suite:** `npm test` on Windows, Node.js `v26.15.1`, Dec 30, 2026: **54 tests, 54 passed, 0 failed**, exit code `0`.
- All tests run against temporary vaults and temporary data folders, never your live vault.
- Tests cover real file operations and real loopback HTTP requests.
- Syntax check: `node --check` on all source files is clean.
- `Docs/PRD.md` now carries the current status and matches this document.

### What was verified live (Dec 27, 2026, previous release)

- Real ChatGPT Web custom MCP connector over a `trycloudflare.com` quick tunnel.
- OAuth 2.1 sign-in from ChatGPT Web to the local consent page.
- `GYOB it` note creation with chat review, user-edited text and byte-exact save.
- Screenshot upload, placement in a note and Obsidian rendering.
- Obsidian desktop rendering of LaTeX (8 math elements and an image in one note, 18 math elements in the other).
- `401` for missing or bad tokens on local and public `/mcp`.
- Token revocation, confirmed by `401 invalid_token`.
- Bridge process stopped cleanly. Vault left with no temp or backup files.

### What is not verified live yet

- The current build's grouped-edit workflow with a real ChatGPT Web connector.
- Current inline image storage in a live ChatGPT conversation (covered by automated tests).
- Live fault injection such as a full disk or antivirus lock (covered by automated tests).

### PRD coverage

All ten PRD capability groups are implemented. Automated tests pass for each. The live check covered the previous release.

| PRD capability | Main tools | Automated | Live check |
|---|---|---|---|
| 1. Read notes and folders | `inventory`, `list`, `read`, `read_many` | Pass | Verified (previous release) |
| 2. Create notes | `create`, `mkdir` | Pass | Verified (previous release) |
| 3. Edit notes | `update`, `patch`, `append`, `preview` | Pass | Verified (previous release) |
| 4. Search formulas and patterns | `search` | Pass | Verified (previous release) |
| 5. Links | `link`, `links` | Pass | Verified (previous release) |
| 6. Screenshots and math | `image`, `image_inbox`, `/upload` | Pass | Verified (previous release, file mode) |
| 7. Move and organize | `move`, `mkdir` | Pass | Verified (previous release) |
| 8. Formula usage and question patterns | `patch`, `append`, `link`, `merge` | Pass | Verified (previous release) |
| 9. Cross-conversation vault | Shared vault, locks, version checks | Pass | Verified (previous release) |
| 10. Isolation and safety | OAuth, local-only admin, path checks, limits | Pass | Verified (previous release) |

The 22 PRD acceptance tests are covered by the automated suite. The full list is in [PRD.md](PRD.md).

### Remaining external limits

1. External Obsidian editors do not honor `.obsidian-bridge-write-lock`.
2. Multi-PC and network folders are untested.
3. Live fault injection was not run.
4. Quick-tunnel URLs change on restart. Reconnect ChatGPT with the new link.
5. The legacy `rust/` folder is unused and untested.
6. The bridge is stopped. Start it with `npm start` when you want to reconnect.
7. The current build has not yet been checked live with a real ChatGPT connector.

---

[Root README](../README.md) · [PRD](PRD.md) · [Architecture drawing](Architecture.excalidraw)
