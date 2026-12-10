// fetch-html.cjs — GET de HTML con axios y respaldo por Firecrawl.
// Uso compartido por veranimes.cjs y latanime.cjs.
// - Primero axios directo (como animev1.cjs).
// - Si el sitio responde 403/429 o devuelve un desafío anti-bot (Cloudflare),
//   reintenta con Firecrawl (mismo patrón que hentai-dl.js): la clave NO va
//   en el repo, se lee de FIRECRAWL_API_KEY o de tmp/firecrawl-api-key.txt
//   (solo en el host). Sin clave, Firecrawl se intenta en modo keyless.
const axios = require('axios')
const fs = require('node:fs')
const path = require('node:path')

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const HTTP_HEADERS = {
  'User-Agent': UA,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
}
const FIRECRAWL_API_URL = 'https://api.firecrawl.dev/v2/scrape'
const FIRECRAWL_KEY_FILE = path.join(__dirname, '..', '..', '..', 'tmp', 'firecrawl-api-key.txt')

class FetchError extends Error {
  constructor(status, message) {
    super(message)
    this.name = 'FetchError'
    this.status = status
  }
}

function isCloudflareBlocked(html) {
  return /Attention Required|cf-error-details|Just a moment|cf-browser-verification|Please enable cookies/i.test(String(html || ''))
}

function readFirecrawlApiKey() {
  const fromEnv = String(process.env.FIRECRAWL_API_KEY || '').trim()
  if (fromEnv) return fromEnv
  try {
    return fs.readFileSync(FIRECRAWL_KEY_FILE, 'utf-8').trim()
  } catch {
    return ''
  }
}

async function fetchViaFirecrawl(url, timeoutMs) {
  const apiKey = readFirecrawlApiKey()
  const res = await globalThis.fetch(FIRECRAWL_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({ url, formats: ['html'], onlyMainContent: false }),
    signal: AbortSignal.timeout(Math.max(10_000, timeoutMs * 3)),
  })
  const json = await res.json().catch(() => null)
  if (!res.ok || !json?.success) {
    const detail = String(json?.error || '').replace(/\s+/g, ' ').trim().slice(0, 140)
    throw new FetchError(res.status || 500, `Firecrawl HTTP ${res.status}${detail ? `: ${detail}` : ''}`)
  }
  const html = String(json?.data?.html || '')
  if (!html || html.length < 200) throw new FetchError(500, 'Firecrawl devolvió HTML vacío')
  if (isCloudflareBlocked(html)) throw new FetchError(403, 'Firecrawl devolvió desafío anti-bot (Cloudflare)')
  return html
}

async function fetchHtml(url, options = {}) {
  const timeoutMs = Number(options.timeoutMs || process.env.REQUEST_TIMEOUT_MS || 15000)
  const headers = { ...HTTP_HEADERS, ...(options.headers || {}) }
  let lastError = null
  try {
    const res = await axios.get(url, {
      timeout: timeoutMs,
      headers,
      maxRedirects: 5,
      // Sin proxy: axios detecta HTTP(S)_PROXY del entorno y en este
      // sandbox lo usa mal (Host authority del egress proxy); en el host
      // no hay proxy configurado, así que no cambia nada allí.
      proxy: false,
      validateStatus: (status) => status >= 200 && status < 400,
    })
    const html = String(res.data ?? '')
    if (isCloudflareBlocked(html)) {
      throw new FetchError(403, 'Bloqueado por desafío anti-bot (Cloudflare)')
    }
    return html
  } catch (error) {
    if (error?.status === 404 || error?.response?.status === 404) {
      throw new FetchError(404, 'HTTP 404')
    }
    lastError = error
  }

  // Solo vale la pena el respaldo si el bloqueo parece anti-bot o rate limit.
  const status = Number(lastError?.response?.status || lastError?.status || 0)
  const looksBlocked = status === 403 || status === 429 ||
    /cloudflare|attention required|just a moment|403/i.test(String(lastError?.message || ''))
  if (!looksBlocked) throw lastError
  try {
    return await fetchViaFirecrawl(url, timeoutMs)
  } catch (firecrawlError) {
    const err = new FetchError(
      status || 403,
      `No se pudo obtener contenido (${lastError?.message || 'bloqueado'}; respaldo Firecrawl: ${firecrawlError.message})`,
    )
    err.cause = firecrawlError
    throw err
  }
}

module.exports = { fetchHtml, fetchViaFirecrawl, isCloudflareBlocked, FetchError }
