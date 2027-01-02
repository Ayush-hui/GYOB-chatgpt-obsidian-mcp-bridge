import { MAX_IMAGE_BYTES } from './config.js'
import { validateImageBuffer } from './inbox.js'

// ChatGPT requires all four properties, including the two optional metadata fields.
export const attachmentSchema = {
  type: 'object',
  properties: {
    download_url: { type: 'string' },
    file_id: { type: 'string' },
    mime_type: { type: 'string' },
    file_name: { type: 'string' },
  },
  required: ['download_url', 'file_id'],
  additionalProperties: false,
}

export async function attachmentBase64(file) {
  try {
    if (typeof file?.file_id !== 'string' || !file.file_id.trim() || typeof file.download_url !== 'string')
      throw new Error('Invalid attachment')
    return (await downloadImage(file.download_url)).toString('base64')
  } catch {
    // Never return a signed download URL in an MCP error.
    throw new Error('Image unavailable. Retry with a fresh attachment from this chat or use the local upload page.')
  }
}

async function downloadImage(raw) {
  const url = new URL(raw)
  // ChatGPT also issues signed Azure Blob links. Trust only the observed storage accounts.
  const signedBlob = [
    'oaisdmntprindiasocentral.blob.core.windows.net',
    'oaisdmntprcentralindia.blob.core.windows.net',
  ].includes(url.hostname) && !!url.searchParams.get('sig')
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    (!signedBlob && !/^(?:files\.oaiusercontent\.com|(?:[a-z0-9-]+\.)?usercontent\.openai\.com|(?:[a-z0-9-]+\.)?oaiusercontent\.com|chatgpt\.com)$/.test(
      url.hostname,
    ))
  )
    throw new Error('Untrusted image source')
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(8000) })
  if (!response.ok || Number(response.headers.get('content-length')) > MAX_IMAGE_BYTES)
    throw new Error('Image unavailable')
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > MAX_IMAGE_BYTES) throw new Error('Image too large')
    chunks.push(chunk)
  }
  const bytes = Buffer.concat(chunks)
  validateImageBuffer(bytes)
  return bytes
}
