import { getDefaultDataDir, isLoopbackHost } from '../src/config.js'
import { loadBridgeConfig, resolveSettings } from '../src/settings.js'

const endpoint = '/.well-known/oauth-protected-resource/mcp'
async function metadata(origin) {
  const response = await fetch(origin + endpoint, { redirect: 'error', signal: AbortSignal.timeout(10000) })
  if (!response.ok) throw new Error('OAuth discovery returned HTTP ' + response.status)
  return (await response.json()).resource
}

try {
  const { config } = await loadBridgeConfig(getDefaultDataDir())
  const { host, port } = resolveSettings({ saved: config })
  if (!isLoopbackHost(host)) throw new Error('Use a loopback host.')
  const local = 'http://' + (host === '::1' ? '[::1]' : host) + ':' + port
  console.log('Checking ' + local)
  const url = new URL(await metadata(local))
  if (url.protocol !== 'https:' || url.href !== url.origin + '/mcp') {
    throw new Error('No public MCP link. Check the tunnel mode.')
  }
  if (await metadata(url.origin) !== url.href) throw new Error('Public link points to a different bridge resource.')
  const response = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    redirect: 'error', signal: AbortSignal.timeout(10000),
  })
  if (response.status !== 401) throw new Error('Expected an OAuth challenge. Received HTTP ' + response.status)
  console.log('Public MCP URL: ' + url.href)
  console.log('OAuth is reachable. Compare this link with the one in ChatGPT.')
} catch (error) {
  console.error(error.cause?.code || error.message)
  console.error('Check the local dashboard. If the bridge just started, wait a minute and retry.')
  process.exitCode = 1
}
