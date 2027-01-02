import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

const day = 86400000

// Error text can contain note paths, arguments or content. Persist only categories.
export function failureReason(error) {
  const message = error?.message || ''
  if (/not found|ENOENT|does not exist/i.test(message)) return 'Not found'
  if (/conflict|version|stale/i.test(message)) return 'Version conflict'
  if (/permission|denied|EACCES/i.test(message)) return 'Access denied'
  if (/limit|too large/i.test(message)) return 'Limit exceeded'
  if (/invalid|required|expected|must/i.test(message)) return 'Validation failed'
  return 'Tool failed'
}

export function createActivity(vault, tools) {
  const dir = vault.dataDir && path.join(vault.dataDir, 'activity', createHash('sha256').update(vault.root).digest('hex'))
  const writes = new Map(tools.map(t => [t.name, !t.annotations.readOnlyHint]))
  const skills = ['gyob-concepts', 'gyob-solution', 'gyob-practice']
  let lastCleanup
  let lost = false

  async function files(today) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    const current = []
    for (const file of await fs.readdir(dir)) {
      if (!/^\d+\.jsonl$/.test(file)) continue
      const target = path.join(dir, file)
      if (parseInt(file, 10) < today - 90) await fs.rm(target, { force: true })
      else current.push(target)
    }
    lastCleanup = today
    return current
  }

  return {
    async record(tool, start, result, error = '') {
      try {
        const time = Date.now()
        const today = Math.floor(time / day)
        if (lastCleanup !== today) await files(today)
        if (result?.verified === false) error = result.failed ? 'Batch step failed' : 'Verification failed'
        // Only a returned skill document proves delivery. A stage alone proves nothing.
        const skill = ['study_context', 'save_study'].includes(tool) && result?.skill ? skills[result.stage - 1] || '' : ''
        const event = { time, tool, write: writes.get(tool), skill, error, ms: Math.max(0, time - start) }
        await fs.appendFile(path.join(dir, today + '.jsonl'), JSON.stringify(event) + '\n', { mode: 0o600 })
      } catch {
        lastCleanup = undefined
        lost = true // Storage failures must never change MCP responses.
      }
    },
    async snapshot() {
      try {
        const events = []
        for (const file of await files(Math.floor(Date.now() / day))) {
          for (const line of (await fs.readFile(file, 'utf8')).split('\n')) {
            if (!line) continue
            const e = JSON.parse(line)
            if (!writes.has(e.tool) || (e.skill !== '' && !skills.includes(e.skill)) ||
                !/^[A-Za-z ]{0,48}$/.test(e.error) || typeof e.error !== 'string' ||
                !Number.isSafeInteger(e.time) || !Number.isSafeInteger(e.ms) || typeof e.write !== 'boolean') {
              throw new Error('Invalid activity')
            }
            if (e.time > Date.now() - 90 * day) events.push(e)
          }
        }
        return { now: Date.now(), events, available: true, incomplete: lost }
      } catch {
        return { available: false, events: [] }
      }
    },
  }
}
