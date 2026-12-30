# Product Requirements Document: GYOB — Secure ChatGPT Web to Obsidian Bridge

**Status:** Implemented. Current build v1.0.0, December 30, 2026.
**Verification:** 54 automated tests, 54 passed, 0 failed on Windows, Node.js `v26.15.1`. Live ChatGPT Web check completed December 27, 2026 on the previous release; the current build has not yet been checked live.
**Priority:** Working Windows integration within one day
**Primary user:** Individual student preparing for Mathematics and Statistics exams
**Related docs:** [README.md](../README.md) · [DOCUMENTATION.md](DOCUMENTATION.md)

---

## Problem Statement

The user learns Mathematics and Statistics with YouTube and ChatGPT Web. Moving explanations, solved questions, formulas, screenshots and links into a local Obsidian vault by hand breaks the study flow.

The user needs ChatGPT Web to read and manage one authorized local vault on explicit command. No manual copying or formatting. Formulas and images must stay intact. Notes must link to each other. Conversations must share the same vault. Unsafe or accidental changes must be blocked.

---

## Solution

**GYOB** is a bridge that connects ChatGPT Web to your local Obsidian vault on Windows. **Obsidian Bridge** is the project name. GYOB is the brand name.

GYOB is a small local server with one job: give ChatGPT Web safe access to one vault.

```
ChatGPT Web → HTTPS tunnel (OAuth 2.1) → local bridge 127.0.0.1:8765 → authorized vault
```

- ChatGPT reads notes, plans changes and calls the bridge's tools.
- The bridge enforces the vault boundary, safe writes and conflict checks.
- Obsidian remains the source of truth. Notes stay plain Markdown.
- The build uses Node.js 22 or newer, ESM and zero runtime npm packages.
- The bridge exposes 19 tools: 8 read-only and 11 write.
- The tunnel is a Cloudflare quick tunnel by default, or your own named tunnel URL.

### Current status at a glance

| Item | Status |
|---|---|
| Automated tests | 54 tests, 54 passed, 0 failed |
| Tool count | 19 (8 read-only, 11 write) |
| Live ChatGPT Web check | Verified Dec 27, 2026 on previous release |
| Current build live check | Not done yet |
| Bridge state | Stopped. OAuth clients and tokens revoked. |
| Legacy `rust/` folder | Unused prototype. Not built or tested. |

### Non-negotiable capabilities

All ten capability groups are implemented:

1. Read existing notes and folders.
2. Create new notes in chosen folders.
3. Edit and update existing notes.
4. Search the vault for related concepts, formulas, patterns and questions.
5. Create and maintain Obsidian links between notes.
6. Add user-supplied screenshots and preserve mathematical equations.
7. Create, move, rename and organize notes and folders.
8. Update question-pattern and formula-usage information.
9. Work from multiple ChatGPT Web conversations against the same vault.
10. Restrict access to the authorized vault and prevent unauthorized access, accidental deletion or overwriting.

### User control

The user starts access once through local OAuth sign-in. That sign-in grants the connected ChatGPT app read and write access to the one chosen vault. Signed-in requests execute immediately.

ChatGPT must still show one plan in chat before writing: paths, proposed structure, exact text or diffs, and any deletions. It waits for the user's review, edits and approval, then runs the approved changes. This is the **GYOB it** flow.

Chat review depends on the ChatGPT client following the connector instructions. ChatGPT may also ask the user to confirm a tool call. The bridge never asks the user to create approval notes or approval tokens.

The bridge does not infer permission from discussion. A draft or chat message changes nothing until ChatGPT calls a write tool.

### Data fidelity

- Notes use Obsidian-compatible Markdown.
- Inline and display math use compatible LaTeX delimiters. The bridge preserves math verbatim.
- Screenshots go directly into the Markdown note as inline data by default. The picture travels with the note.
- On explicit request, `storage: "file"` saves a separate image file beside the note and links it.
- Images can come from ChatGPT as base64 or from the local screenshot upload page. The upload page covers cases where ChatGPT Web does not pass raw image bytes to custom MCP tools.
- Accepted formats: PNG, JPEG, GIF and WebP, up to 10 MB each.

### Knowledge structure boundary

The user's study knowledge has four sections: Conceptual Notes, Fully Solved Questions, Question Patterns and Formula Notes.

- Every solved question is its own note.
- Formulas and patterns are reusable and linked rather than duplicated.
- The bridge does not impose folder names, templates or note schemas.
- It provides general tools so ChatGPT can follow the user's own structure.

---

## User Stories

1. As a student, I want to connect ChatGPT Web to my local Windows Obsidian vault so that I can manage notes without copying them by hand.
2. As a student, I want to use the custom MCP server interface so that the bridge is available inside ChatGPT Web.
3. As a student, I want to browse folders so that ChatGPT can inspect my organization before writing.
4. As a student, I want to read a note so that ChatGPT can preserve context when editing it.
5. As a student, I want to search notes by text so that related information can be found.
6. As a student, I want to search note names and metadata so that formulas and patterns can be reused.
7. As a student, I want ChatGPT to create a note in a chosen location so that content goes into the correct section.
8. As a student, I want ChatGPT to update a specific note so that corrections show up in Obsidian.
9. As a student, I want to preview proposed content before saving so that I stay in control of what is written.
10. As a student, I want no write before an explicit command so that discussion does not change my vault.
11. As a student, I want each solved question saved as its own note so that it can be linked precisely.
12. As a student, I want questions linked to concepts so that I can move between explanations and practice.
13. As a student, I want questions linked to formula notes so that formula use is traceable.
14. As a student, I want questions linked to patterns so that recurring types can be reviewed together.
15. As a student, I want links to stay valid after note moves and renames so that my knowledge graph stays usable.
16. As a student, I want to create folders when requested so that I can organize notes.
17. As a student, I want to move and rename notes so that I can reorganize without editing files by hand.
18. As a student, I want to move and rename folders so that I can keep the vault structured.
19. As a student, I want inline math preserved so that expressions stay correct and readable.
20. As a student, I want displayed equations preserved so that worked solutions render correctly.
21. As a student, I want an uploaded screenshot inserted into a chosen note so that the picture stays with its explanation.
22. As a student, I want image insertion to need an explicit instruction so that pictures are never saved without permission.
23. As a student, I want formula usage updated so that formulas link to questions and papers.
24. As a student, I want a question pattern updated with another solved question so that recurring patterns stay together.
25. As a student, I want patterns merged on command so that duplicate pattern notes can be combined safely.
26. As a student, I want existing formulas and patterns checked before creating new ones so that duplicates are reduced.
27. As a student, I want separate concept, practice and workspace conversations to reach the same vault.
28. As a student, I want writes from different conversations to detect conflicts so that stale edits do not silently replace newer work.
29. As a student, I want the bridge limited to one authorized vault so that other files on my PC stay out of reach.
30. As a student, I want the network connection authenticated and encrypted so that outsiders cannot reach my notes.
31. As a student, I want unsafe deletion or overwrite rejected or constrained so that important content is not lost by accident.
32. As a student, I want normal edits without automatic previous-version backups so that the system matches my preference.
33. As a student, I want clear tool errors so that I know when a save or update failed.
34. As a student, I want ChatGPT to verify writes by reading the result so that it does not claim success too early.
35. As a student, I want setup on Windows to be simple so that I can start studying the same day.
36. As a student, I want a small open-source base so that the bridge can be extended later.
37. As a student, I want to disconnect and revoke access so that I stay in control.
38. As a student, I want changes limited to the scope of my command so that unrelated notes stay untouched.
39. As a student, I want reads and search to work without giving access to my whole computer.
40. As a student, I want to know which step failed in a multi-note update so that I can retry safely.

---

## Implementation Decisions

### Confirmed decisions

1. **Client:** ChatGPT Web custom MCP server, with OAuth 2.1.
2. **Environment:** Windows with one local Obsidian vault, Node.js 22 or newer.
3. **Runtime:** ESM with zero runtime npm dependencies.
4. **Protocol:** MCP over Streamable HTTP at `/mcp`, protocol versions `2025-06-18` and `2025-03-26`.
5. **Transport:** Cloudflare quick tunnel by default; named tunnel URL on request; local-only mode for this PC only.
6. **Source of truth:** The local vault.
7. **Write model:** Local OAuth sign-in grants access. ChatGPT shows one plan in chat. Approved requests run immediately.
8. **Tools:** 19 tools.

   - Read-only: `inventory`, `read_many`, `list`, `read`, `search`, `links`, `preview`, `image_inbox`.
   - Write: `batch`, `delete`, `create`, `update`, `patch`, `append`, `mkdir`, `move`, `link`, `image`, `merge`.

9. **Media:** Inline Markdown image data by default. Separate file only with `storage: "file"`. Local screenshot inbox at `/upload` with formats PNG, JPEG, GIF and WebP up to 10 MB.
10. **Organization:** No fixed folder hierarchy, naming rules, templates or note schema.
11. **Backup policy:** No automatic previous-version backups for ordinary edits. Version checks and atomic writes still protect every change. Merges keep an archive outside the vault.
12. **Deletion:** `delete` moves notes and folders to hidden `.gyob-trash` inside the vault. Nonempty folders need a reviewed subtree version and `recursive: true`.
13. **Settings:** Saved once by `npm run setup` in `%LOCALAPPDATA%\obsidian-bridge\config.json`. Precedence: flag > environment variable > saved setting > default.
14. **Legacy:** The `rust/` folder is an unused prototype. It is not built, tested or connected.

### Safeguards implemented

1. **One vault only.** Forward-slash vault-relative paths. Rejects traversal, absolute paths, hidden entries, backslashes, `:` or alternate data streams, control characters, invalid Windows characters, trailing dots or spaces, and reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM0`–`COM9`, `LPT0`–`LPT9`). Blocks symlink and junction escapes. Folder checks ignore case.
2. **Authentication.** OAuth 2.1 with PKCE `S256` and Dynamic Client Registration. Redirect addresses are allowlisted. Sign-in approval happens only on the local loopback page `/oauth/authorize`. The public `/authorize` page only hands off and rejects `POST` with `405`. Requests with proxy headers or a non-loopback `Host` are blocked on local routes.
3. **Tokens.** Codes last 5 minutes and work once. Access tokens last 1 hour. Refresh tokens last 30 days and rotate. Reusing an old refresh token revokes the family. `auth-state.json` stores only SHA-256 hashes.
4. **Rate limits and caps.** Public `/register` allows 30 requests per minute per IP; public `/authorize` allows 60 per minute. One client may have 10 redirect URIs. At most 100 clients and 200 pending requests (`503` when full).
5. **Least privilege.** No shell tool. No access outside the vault. 8 read-only and 11 write tools with accurate annotations.
6. **Conflict safety.** Every edit needs an exact SHA-256 `expected_version`. Stale versions fail with a conflict. `preview` makes zero changes.
7. **Atomic writes.** Writes use temporary files, read-back verification and rollback. Failed writes leave no leftovers.
8. **Cross-process lock.** `.obsidian-bridge-write-lock` serializes writes from multiple bridge instances. Dead-process and orphan locks recover safely. Fresh locks are never overwritten.
9. **Link integrity.** `move` repairs wiki links, embeds, aliases, headings, block refs, Markdown links and images in one transaction, with rollback on error.
10. **Reversible deletion.** `delete` trashes items under `.gyob-trash`. Empty folders need no version. Nonempty folders need `inventory(folder, review_delete: true)` and a consistent subtree version, passed with `recursive: true`. Hidden entries, symlinks and hard links block recursive deletion. Links are not repaired on delete.
11. **Safe merge.** `merge` appends all source content to the target with a merge marker, rebases relative links and images, rewrites inbound links, and archives the source outside the live vault under `%LOCALAPPDATA%\obsidian-bridge\trash\`. No silent deletion. Same-file merge is rejected.
12. **Ordered batches.** `batch` runs up to 25 write tools in order. `$previous` reuses the version from the previous step on the same note. `$move:<index>` uses a version returned by an earlier move. The batch stops at the first failure. Earlier verified changes stay saved.
13. **Local-only pages.** Dashboard, upload, inbox, OAuth consent and revoke-all require direct local requests. They check exact origin, same-origin `Sec-Fetch-Site` when supplied, and CSRF tokens. HTML pages send `Referrer-Policy: same-origin`. Consent pages restrict form posts to the registered redirect origin.
14. **Clear errors and verified results.** Tool results report clear error messages, the failed index and skipped count in batches, affected paths, and `verified: true` after read-back.
15. **No secret or note logging.** Logs hold routes, status, timing and tool names only.
16. **Easy operations.** `setup`, `doctor`, `check`, `start`, `revoke` and `revoke --offline` cover setup, checks, running and revoking. `doctor` exits nonzero on failed checks.
17. **Limits.** Note text with short image references 2 MB. Whole note with embedded images 16 MB. Image 10 MB. `read_many` 25 notes or 2 MB. `inventory` 500 entries default, 1,000 maximum. `search` 200 results maximum.

### Research candidates (historical)

Early research looked at existing Obsidian MCP bridges, the Obsidian Local REST API, and tunnel options. None met all needs with a simple single-user Windows setup and OAuth. The project chose a small purpose-built Node.js bridge instead. This is a past decision, not an open task.

---

## Testing Decisions

### Primary acceptance seam

One end-to-end seam: **ChatGPT Web custom MCP connection → bridge → authorized test vault → read-back verification**. Test observable behavior, not internal details. Use a disposable vault first.

### Automated test suite

`npm test` runs `node --test test/*.test.js` on Windows with Node.js `v26.15.1`.

**Result on December 30, 2026: 54 tests, 54 passed, 0 failed, 0 skipped, exit code 0.**

| Test file | Tests | Focus |
|---|---|---|
| `test/auth.test.js` | 4 | OAuth, client allowlist, PKCE, loopback sign-in, expiry, caps, state saves |
| `test/bridge.test.js` | 4 | Core vault tools, versions, search, move and links, merge archive, Windows paths |
| `test/links.test.js` | 3 | Link parsing, analysis, rewriting, code-block immunity |
| `test/mcp-and-admin.test.js` | 10 | MCP protocol, 401 challenges, local admin checks, inbox, OAuth routes, limits, proxy blocking |
| `test/multiprocess.test.js` | 1 | Two instances writing safely |
| `test/recovery.test.js` | 1 | Lock recovery and live-owner safety |
| `test/reviewer-regressions.test.js` | 10 | Security headers, URL checks, client IP, inbox files, complex links, code and math, tags, previews, rollback |
| `test/scripts.test.js` | 6 | Doctor, revoke, URL warnings, tunnel failure, settings order, setup recovery |
| `test/setup-config.test.js` | 4 | Setup flags, saved settings, overrides, corrupt settings, revoke with saved settings |
| `test/vault-hardening.test.js` | 11 | Merge paths, casing, Markdown edges, rollback, search, `.MD` notes, LaTeX, Windows names, locks, images |

All tests use temporary vaults and temporary data folders. They never touch the live vault.

### Acceptance tests

Status key: **Automated** = covered by the passing suite. **Live** = also checked live on December 27, 2026 with the previous release.

| # | Test | Status |
|---|---|---|
| 1 | Connect ChatGPT Web to the local Windows vault over HTTPS | Automated. Live verified on previous release. |
| 2 | List folders and read an existing note | Automated. Live verified on previous release. |
| 3 | Search for a formula or pattern and return the right note | Automated. Live verified on previous release. |
| 4 | Prepare a note without saving; no filesystem change | Automated. Live verified on previous release. |
| 5 | Save a concept note in the requested location; read it back | Automated. Live verified on previous release. |
| 6 | Create a separate solved-question note and check content | Automated. Live verified on previous release. |
| 7 | Update a note and keep unrelated content | Automated. Live verified on previous release. |
| 8 | Link question, formula, concept and pattern notes; open in Obsidian | Automated. Live verified on previous release. |
| 9 | Rename and move a linked note; links resolve or are repaired | Automated. Live verified on previous release. |
| 10 | Create, move and rename a folder | Automated. Live verified on previous release. |
| 11 | Insert a screenshot; verify it exists locally and renders in Obsidian | Automated (inline default and file mode). Live verified on previous release (file mode). |
| 12 | Preserve inline, display, fraction, exponent, matrix and aligned LaTeX | Automated. Live verified on previous release. |
| 13 | Update formula references and pattern membership without duplicates | Automated. Live verified on previous release. |
| 14 | Two separate ChatGPT conversations read and update the same vault | Automated. Live verified on previous release. |
| 15 | Stale concurrent update fails with a conflict | Automated. Live verified on previous release. |
| 16 | Access outside the allowed vault is rejected | Automated. Live verified on previous release. |
| 17 | Path traversal and unsafe overwrite are rejected | Automated. Live verified on previous release. |
| 18 | Unauthorized access to `/mcp` is rejected | Automated. Live verified on previous release. |
| 19 | Simulated failed or interrupted write reports the error and leaves state inspectable | Automated. Not run live. |
| 20 | Re-read the affected note before claiming success | Automated. Live verified on previous release. |
| 21 | No automatic previous-version backup on normal edits | Automated. Live verified on previous release. |
| 22 | Stop the service and revoke credentials | Automated. Live verified on previous release. |

### Live check record (December 27, 2026)

Run against a disposable test vault with real ChatGPT Web, a Cloudflare quick tunnel, and Obsidian desktop 1.16.2:

- Custom connector created with a `trycloudflare.com` URL. OAuth sign-in, token exchange and MCP start worked.
- `GYOB it` created a note after chat review and an approval step, and saved the user-edited text exactly.
- An uploaded screenshot was inserted into a note. Obsidian rendered the image and the math: 8 math elements plus a 360×220 image in one note, 18 math elements in the other.
- Missing and bad tokens got `401` on local and public `/mcp`.
- Revoke worked. The saved token then got `401 invalid_token`.
- The bridge stopped cleanly. The vault had no temp, backup, swap or lock files.

This check used the previous release (15 tools, per-write local approval page, separate screenshot file). The current build (19 tools, grouped edits, inline images by default, trash-based delete) passes the automated suite but has not yet been checked live.

### Completion criteria

The bridge is accepted when all ten capability groups pass observable tests in the supported environment. Automated coverage is complete and passing for the current build. Live end-to-end confirmation of the current build with a real ChatGPT Web connector is still open. Connection success alone is not enough.

---

## Current Limits

1. External Obsidian editors do not honor `.obsidian-bridge-write-lock`.
2. Multi-PC and network-folder concurrency is untested.
3. Live fault injection (disk full, antivirus lock mid-write) was not performed. Automated tests cover those paths.
4. Quick-tunnel links change on restart. Use a named tunnel with `--public-url` for a stable link.
5. The bridge is currently stopped. `auth-state.json` holds 0 clients, 0 codes, 0 access tokens and 0 refresh tokens.
6. The current build has not yet been checked live with a real ChatGPT connector.
7. The legacy `rust/` folder is unused and untested.
8. Voice Mode tool support is not verified.

---

## Out of Scope

1. Writing, installing or refining the Concept, Question Solving, Question Pattern or Formula AI skills.
2. Final note templates, filenames, folder hierarchy or internal metadata schema.
3. A separate web or desktop study app.
4. Autonomous note saving without an explicit user command.
5. Automatic transcription or extraction from YouTube videos.
6. Replacing ChatGPT's tutoring or reasoning with logic inside the bridge.
7. Automatic previous-version backups for every edit.
8. Public multi-user hosting, payments or SaaS.
9. A separate revision section or attachment knowledge section.

---

## Further Notes

- **Open items:** Live check of the current build with a real ChatGPT Web connector. Voice Mode support. Live fault injection.
- **History:** Earlier builds used a local approval page for each write and a static token prototype before OAuth. Both were replaced. The current model is local OAuth sign-in, one plan reviewed in chat, and immediate signed-in execution.
- **Publishing:** This document lives in the repository as a standalone PRD.
