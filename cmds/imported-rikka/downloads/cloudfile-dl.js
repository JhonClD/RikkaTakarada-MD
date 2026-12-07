import axios from 'axios'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { lookup as mimeLookup } from 'mime-types'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000
const MIN_VALID_BYTES = 256 * 1024
const MAX_HOPS = 5
const TEMP_ROOT = path.resolve(process.env.CLOUDFILE_TEMP_DIR || path.join(os.tmpdir(), 'rikka-cloudfile'))
const LABYRINTH_MESSAGE = '1CloudFile encadena redirecciones con espera/JS (widklc → usdcniw → …); no se llega al archivo sin navegador.'

function allowedHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '')
  return host === '1cloudfile.com' || host.endsWith('.1cloudfile.com')
}

export function parseCloudfileUrl(value) {
  let url
  try { url = new URL(String(value || '').trim()) } catch (_) {
    throw new Error('El enlace no es una URL válida de 1CloudFile.')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port || !allowedHost(url.hostname)) {
    throw new Error('Solo acepto enlaces de 1cloudfile.com.')
  }
  const pathMatch = url.pathname.match(/^\/([a-z0-9_-]{3,80})\/?$/i)
  if (!pathMatch) throw new Error('No pude reconocer el identificador del archivo en el enlace 1CloudFile.')
  return { id: pathMatch[1], url: url.href }
}

export function extractCloudfileMedia(html, pageUrl) {
  const source = String(html || '')
  const id = (() => { try { return parseCloudfileUrl(pageUrl).id } catch (_) { return '' } })()
  // El botón "Download File" abre la cadena de redirección con window.open('URL', '_blank').
  const candidates = [...source.matchAll(/window\.open\(\s*['"](https?:\/\/[^'"]+)['"]/gi)].map(m => m[1])
  const redirectUrl = candidates.find(u => {
    try { return new URL(u).hostname.toLowerCase() !== '1cloudfile.com' } catch (_) { return false }
  }) || candidates[0]
  if (!redirectUrl) throw new Error(`No encontré el botón de descarga de 1CloudFile (ID ${id || 'desconocido'}). La página puede haber cambiado de formato.`)
  let fileName = ''
  try {
    const u = new URL(redirectUrl)
    fileName = u.searchParams.get('n') || u.searchParams.get('name') || ''
  } catch (_) {}
  if (!fileName) {
    fileName = source.match(/<title>\s*([^<]*?)\s*- 1Cloud File/i)?.[1]?.trim() || ''
  }
  return { id, redirectUrl, fileName }
}

function isInterstitial(html) {
  const text = String(html || '').toLowerCase()
  return (
    /preparing your download|preparing your file|please wait|countdown|captcha|verify you are human|click here to continue/i.test(text) ||
    /countdowntimer|display\(\)|settimeout/i.test(text)
  )
}

function nextHopFromHtml(html, baseUrl) {
  const source = String(html || '')
  const open = source.match(/window\.open\(\s*['"](https?:\/\/[^'"]+)['"]/i)?.[1]
  if (open) return open
  const location = source.match(/(?:window\.location(?:\.href)?|location\.href)\s*=\s*['"](https?:\/\/[^'"]+)['"]/i)?.[1]
  if (location) return location
  const meta = source.match(/<meta[^>]*http-equiv=["']?refresh["']?[^>]*content=["']?\d+;\s*url=(https?:\/\/[^"'\s>]+)/i)?.[1]
  if (meta) return meta
  const anchor = source.match(/<a[^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>(?:[^<]{0,80}download[^<]{0,80})<\/a>/i)?.[1]
  if (anchor) return anchor
  return null
}

async function downloadStream(mediaUrl, destPath, referer, signal) {
  const response = await axios.get(mediaUrl, {
    responseType: 'stream',
    headers: { 'User-Agent': UA, Accept: '*/*', Referer: referer },
    timeout: DOWNLOAD_TIMEOUT_MS,
    maxRedirects: 5,
    maxContentLength: MAX_DOWNLOAD_BYTES,
    signal,
    validateStatus: status => status >= 200 && status < 300,
  })
  const contentType = String(response.headers['content-type'] || '').toLowerCase()
  if (/text\/html|application\/json|javascript/i.test(contentType)) {
    response.data.destroy()
    throw new Error('1CloudFile devolvió una página, no el archivo.')
  }
  const expected = Number(response.headers['content-length'] || 0)
  if (expected > MAX_DOWNLOAD_BYTES) {
    response.data.destroy()
    throw new Error('El archivo supera el límite de 2 GB.')
  }
  let bytes = 0
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length
      if (bytes > MAX_DOWNLOAD_BYTES) callback(new Error('El archivo supera el límite de 2 GB.'))
      else callback(null, chunk)
    },
  })
  try {
    await pipeline(response.data, limiter, fs.createWriteStream(destPath, { flags: 'wx' }), { signal })
  } catch (error) {
    await fs.promises.rm(destPath, { force: true })
    throw error
  }
  const stat = await fs.promises.stat(destPath)
  if (stat.size < MIN_VALID_BYTES) {
    await fs.promises.rm(destPath, { force: true })
    throw new Error('El archivo recibido parece incompleto.')
  }
  return { stat, contentType }
}

export async function downloadCloudfileFile(inputUrl, outputPath, { signal } = {}) {
  const parsed = parseCloudfileUrl(inputUrl)
  const pageUrl = `https://1cloudfile.com/${parsed.id}`
  let response
  try {
    response = await axios.get(pageUrl, {
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*' },
      timeout: 20_000,
      maxRedirects: 5,
      maxContentLength: 5 * 1024 * 1024,
      responseType: 'text',
      signal,
      validateStatus: status => status >= 200 && status < 400,
    })
  } catch (error) {
    throw new Error(`No pude abrir la página de 1CloudFile (ID ${parsed.id}): ${error?.message || error}`)
  }
  const { redirectUrl, fileName } = extractCloudfileMedia(String(response.data || ''), pageUrl)

  // Sigue la cadena window.open/location (máx. 5 saltos) buscando video o .mp4.
  let currentUrl = redirectUrl
  let referer = pageUrl
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    let head
    try {
      head = await axios.head(currentUrl, {
        headers: { 'User-Agent': UA, Accept: '*/*', Referer: referer },
        timeout: 15_000,
        maxRedirects: 5,
        signal,
        validateStatus: status => status >= 200 && status < 400,
      })
    } catch (_) {
      head = null
    }
    const headType = String(head?.headers?.['content-type'] || '').toLowerCase()
    const finalUrl = head?.request?.res?.responseUrl || currentUrl
    if (head && /^video\//.test(headType)) {
      const { stat, contentType } = await downloadStream(finalUrl, outputPath, referer, signal)
      const extension = path.extname(new URL(finalUrl).pathname) || (fileName && path.extname(fileName)) || '.mp4'
      return { filePath: outputPath, fileSize: stat.size, extension, mimetype: mimeLookup(extension) || contentType.split(';')[0] || 'video/mp4' }
    }
    if (head && /\.mp4(?:[?#]|$)/i.test(finalUrl) && !/text\/html/i.test(headType)) {
      const { stat, contentType } = await downloadStream(finalUrl, outputPath, referer, signal)
      const extension = path.extname(new URL(finalUrl).pathname) || '.mp4'
      return { filePath: outputPath, fileSize: stat.size, extension, mimetype: mimeLookup(extension) || contentType.split(';')[0] || 'video/mp4' }
    }

    const page = await axios.get(currentUrl, {
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*', Referer: referer },
      timeout: 20_000,
      maxRedirects: 5,
      maxContentLength: 5 * 1024 * 1024,
      responseType: 'text',
      signal,
      validateStatus: status => status >= 200 && status < 400,
    })
    const html = String(page.data || '')
    const pageFinalUrl = page.request?.res?.responseUrl || currentUrl
    const pageType = String(page.headers['content-type'] || '').toLowerCase()
    if (/^video\//.test(pageType) || /\.mp4(?:[?#]|$)/i.test(pageFinalUrl)) {
      const { stat, contentType } = await downloadStream(pageFinalUrl, outputPath, referer, signal)
      const extension = path.extname(new URL(pageFinalUrl).pathname) || (fileName && path.extname(fileName)) || '.mp4'
      return { filePath: outputPath, fileSize: stat.size, extension, mimetype: mimeLookup(extension) || contentType.split(';')[0] || 'video/mp4' }
    }
    if (isInterstitial(html)) throw new Error(LABYRINTH_MESSAGE)
    const next = nextHopFromHtml(html, pageFinalUrl)
    if (!next) throw new Error(LABYRINTH_MESSAGE)
    referer = pageFinalUrl
    currentUrl = new URL(next, pageFinalUrl).href
  }
  throw new Error(LABYRINTH_MESSAGE)
}

function getInput(m, text, args) {
  const quoted = m.quoted?.text || m.quoted?.caption || ''
  const value = String(text || args?.[0] || quoted || '').match(/https?:\/\/[^\s<>]+/i)?.[0] || ''
  return value.replace(/[),.!?;:'"\]}>]+$/g, '')
}

const handler = async (m, { conn, text, args, usedPrefix, command }) => {
  const input = getInput(m, text, args)
  if (!input) return m.reply(`Envía o responde a un enlace 1CloudFile.\nEjemplo: *${usedPrefix || '.'}${command || 'cloudfile'} https://1cloudfile.com/ID*`)

  let parsed
  try { parsed = parseCloudfileUrl(input) } catch (error) { return m.reply(`❌ ${error.message}`) }

  if (!global.cloudfileActiveDownloads) global.cloudfileActiveDownloads = new Set()
  const lockKey = `${m.chat}:${m.sender}`
  if (global.cloudfileActiveDownloads.has(lockKey)) return m.reply('⏳ Ya tienes una descarga 1CloudFile activa en este chat.')
  global.cloudfileActiveDownloads.add(lockKey)

  const tempDir = path.join(TEMP_ROOT, randomUUID())
  const outputPath = path.join(tempDir, `cloudfile-${parsed.id}.mp4`)
  let statusKey = null
  const update = async message => {
    if (statusKey) {
      try { await conn.sendMessage(m.chat, { text: message, edit: statusKey }) } catch (_) {}
    }
  }
  try {
    await fs.promises.mkdir(tempDir, { recursive: true })
    const sent = await conn.sendMessage(m.chat, { text: `🔎 Resolviendo 1CloudFile · ID ${parsed.id}…` }, { quoted: m })
    statusKey = sent?.key || null
    await update('⬇️ Descargando desde 1CloudFile…')
    const result = await downloadCloudfileFile(parsed.url, outputPath)
    const sizeMB = (result.fileSize / 1024 / 1024).toFixed(1)
    const filename = `CloudFile-${parsed.id}${result.extension}`
    await conn.sendMessage(m.chat, {
      document: { url: outputPath },
      fileName: filename,
      mimetype: result.mimetype,
      caption: `✅ Descarga 1CloudFile completada\n📦 Tamaño: ${sizeMB} MB`,
    }, { quoted: m })
    await update(`✅ Enviado: ${filename}`)
  } catch (error) {
    console.error(`[CLOUDFILE] Error · ID ${parsed.id} · ${error?.message || error}`)
    const message = `❌ ${String(error?.message || 'Falló la descarga 1CloudFile.').slice(0, 500)}`
    if (statusKey) await update(message)
    else await m.reply(message)
  } finally {
    global.cloudfileActiveDownloads.delete(lockKey)
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

handler.help = ['cloudfile <enlace>']
handler.tags = ['downloader']
handler.command = /^(cloudfile|cloud|1cloudfile)$/i

export default handler
