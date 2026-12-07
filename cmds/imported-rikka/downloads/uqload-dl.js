import axios from 'axios'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

// Uqload (XFileSharing).
// Mecanismo según la librería uqload-dl (uqload.py):
// 1. GET https://{host}/{id} → título y duración.
// 2. GET https://{host}/d/{id} → tabla de calidades: filas <tr> con
//    <a href="<url de descarga>"> en la 1ª columna y
//    "<resolución>, <tamaño>" en la 2ª.
// 3. GET qualities[0].url → form id="F1" con inputs op/id/mode/hash.
// 4. POST esa URL con el payload → página con
//    <a class="...download-btn" href="<mp4 directo>">.
// Se elige la primera calidad (la mejor según la librería).
// NO hay URL real de Uqload disponible para verificar en vivo
// (el /process de VerAnimes está bloqueado en el sandbox): los
// extractores se verificaron contra un fixture sintético construido
// con la estructura documentada en uqload.py.

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const MAX_DOWNLOAD_BYTES = 2048 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000
const MIN_VALID_BYTES = 256 * 1024
const TEMP_ROOT = path.resolve(process.env.UQLOAD_TEMP_DIR || path.join(os.tmpdir(), 'rikka-uqload'))

function allowedHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '')
  return /^([a-z0-9-]+\.)?uqload\.[a-z]{2,}$/i.test(host)
}

export function parseUqloadUrl(value) {
  const trimmed = String(value || '').trim()
  const match = trimmed.match(/^https?:\/\/(?:[^/]+\.)?uqload\.[a-z]+\/(?:embed-|d\/)?([a-zA-Z0-9_-]+)(?:\.html)?(?:[?#].*)?$/i)
  if (!match) throw new Error('El enlace no es una URL válida de Uqload.')
  let url
  try { url = new URL(trimmed) } catch (_) {
    throw new Error('El enlace no es una URL válida de Uqload.')
  }
  if (url.username || url.password || url.port || !allowedHost(url.hostname)) {
    throw new Error('Solo acepto enlaces de uqload.com / uqload.io / uqload.is.')
  }
  return { id: match[1], url: url.href, host: url.hostname.toLowerCase() }
}

function formatBytes(value) {
  const bytes = Number(value) || 0
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${bytes} B`
}

function sanitizeFilename(name) {
  return String(name || '').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120) || null
}

function validateHtmlResponse(html) {
  if (/No such file|File Not Found/i.test(String(html || ''))) {
    throw new Error('El video de Uqload no existe o fue eliminado.')
  }
}

// GET https://{host}/d/{id}: filas <tr><td><a href="...">…</a></td>
// <td>1080p, 1.2 GB</td></tr>. La primera fila es la mejor calidad.
export function extractUqloadQualities(html) {
  validateHtmlResponse(html)
  const qualities = []
  for (const row of String(html || '').matchAll(/<tr>(.*?)<\/tr>/gis)) {
    const columns = [...row[1].matchAll(/<td>(.*?)<\/td>/gis)].map(c => c[1])
    if (columns.length < 2) continue
    const link = columns[0].match(/<a\s+href="([^"]+)"/i)
    if (!link) continue
    const parts = columns[1].split(',', 2).map(s => s.trim())
    if (!parts[0]) continue
    qualities.push({ url: link[1], resolution: parts[0], size: parts[1] || '' })
  }
  if (!qualities.length) throw new Error('No pude encontrar las calidades del video en Uqload.')
  return qualities
}

// Form id="F1" con los inputs op/id/mode/hash que exige el POST.
export function extractUqloadPayload(html) {
  const form = String(html || '').match(/<form[^>]*id="F1"[^>]*>(.*?)<\/form>/is)
  if (!form) throw new Error('No pude encontrar el formulario de descarga de Uqload.')
  const payload = {}
  for (const input of form[1].matchAll(/<input[^>]*name="(op|id|mode|hash)"[^>]*value="([^"]*)"/gi)) {
    payload[input[1].toLowerCase()] = input[2]
  }
  if (!payload.op || !payload.id) throw new Error('El formulario de descarga de Uqload está incompleto.')
  return payload
}

// Página tras el POST: <a class="...download-btn" href="<mp4 directo>">
// y el tamaño en una fila <tr><td>123456789 bytes</td>…</tr>.
export function extractUqloadMedia(html) {
  const match = String(html || '').match(/<a[^>]*href="([^"]+)"[^>]*class="[^"]*download-btn[^"]*"/i)
    || String(html || '').match(/<a[^>]*class="[^"]*download-btn[^"]*"[^>]*href="([^"]+)"/i)
  if (!match) throw new Error('No pude extraer el enlace directo de Uqload.')
  let fileSize = 0
  for (const row of String(html || '').matchAll(/<tr>(.*?)<\/tr>/gis)) {
    const columns = [...row[1].matchAll(/<td>(.*?)<\/td>/gis)].map(c => c[1])
    if (!columns.length) continue
    const parts = columns[0].split(' ')
    if (parts[1] === 'bytes' && /^\d+$/.test(parts[0])) { fileSize = Number(parts[0]); break }
  }
  return { mediaUrl: match[1], fileSize }
}

// GET https://{host}/{id}: título en el primer <span> y duración en
// un <textarea> con el patrón "[1280x720, 23:45]".
export function extractUqloadTitleAndDuration(html) {
  validateHtmlResponse(html)
  let duration = null
  for (const area of String(html || '').matchAll(/<textarea[^>]*>(.*?)<\/textarea>/gis)) {
    const found = area[1].match(/\[(\d+x\d+),\s*((\d+:)*\d+)\]/)
    if (found) { duration = found[2].trim(); break }
  }
  const titleMatch = String(html || '').match(/<span[^>]*>\s*(.*?)\s*<\/span>/is)
  const title = titleMatch ? sanitizeFilename(titleMatch[1].replace(/<[^>]*>/g, '').trim()) : null
  return { title, duration }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function getPage(url, { signal, referer } = {}) {
  const response = await axios.get(url, {
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*', ...(referer ? { Referer: referer } : {}) },
    timeout: 20_000,
    maxRedirects: 5,
    maxContentLength: 5 * 1024 * 1024,
    responseType: 'text',
    signal,
    validateStatus: status => status >= 200 && status < 400,
  })
  const finalUrl = response.request?.res?.responseUrl || url
  if (!allowedHost(new URL(finalUrl).hostname)) throw new Error('Uqload redirigió a un host no permitido.')
  return { html: String(response.data || ''), url: finalUrl }
}

async function resolveUqloadMedia(parsed, signal) {
  const base = `https://${parsed.host}`
  const { html: homeHtml } = await getPage(`${base}/${parsed.id}`, { signal })
  const { title, duration } = extractUqloadTitleAndDuration(homeHtml)
  await sleep(1000)
  const { html: qualitiesHtml } = await getPage(`${base}/d/${parsed.id}`, { signal, referer: `${base}/${parsed.id}` })
  const qualities = extractUqloadQualities(qualitiesHtml)
  const best = qualities[0]
  await sleep(1000)
  const { html: downloadPage } = await getPage(best.url, { signal, referer: `${base}/d/${parsed.id}` })
  const payload = extractUqloadPayload(downloadPage)
  await sleep(1000)
  const response = await axios.post(best.url, new URLSearchParams(payload).toString(), {
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,*/*',
      'Content-Type': 'application/x-www-form-urlencoded',
      Referer: best.url,
    },
    timeout: 20_000,
    maxRedirects: 5,
    maxContentLength: 5 * 1024 * 1024,
    responseType: 'text',
    signal,
    validateStatus: status => status >= 200 && status < 400,
  })
  const { mediaUrl, fileSize } = extractUqloadMedia(String(response.data || ''))
  return { mediaUrl, fileSize, title, duration, resolution: best.resolution }
}

async function downloadMedia(mediaUrl, destPath, referer, signal) {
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
    throw new Error('Uqload devolvió una página de error, no el archivo de video.')
  }
  const expected = Number(response.headers['content-length'] || 0)
  if (expected > MAX_DOWNLOAD_BYTES) {
    response.data.destroy()
    throw new Error(`El video supera el límite de ${Math.round(MAX_DOWNLOAD_BYTES / 1024 / 1024)} MB.`)
  }
  let bytes = 0
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length
      if (bytes > MAX_DOWNLOAD_BYTES) callback(new Error(`El video supera el límite de ${Math.round(MAX_DOWNLOAD_BYTES / 1024 / 1024)} MB.`))
      else callback(null, chunk)
    },
  })
  try {
    await pipeline(response.data, limiter, fs.createWriteStream(destPath, { flags: 'wx' }))
  } catch (error) {
    await fs.promises.rm(destPath, { force: true })
    throw error
  }
  const stat = await fs.promises.stat(destPath)
  if (stat.size < MIN_VALID_BYTES) {
    await fs.promises.rm(destPath, { force: true })
    throw new Error('El archivo recibido parece incompleto o no es un video válido.')
  }
  console.log(`[UQLOAD] Descarga completa · ${formatBytes(stat.size)}`)
  return stat
}

export async function downloadUqloadFile(inputUrl, outputPath, { signal } = {}) {
  const parsed = parseUqloadUrl(inputUrl)
  const { mediaUrl } = await resolveUqloadMedia(parsed, signal)
  const file = await downloadMedia(mediaUrl, outputPath, parsed.url, signal)
  return { filePath: outputPath, fileSize: file.size, extension: '.mp4', mimetype: 'video/mp4' }
}

function getInput(m, text, args) {
  const quoted = m.quoted?.text || m.quoted?.caption || ''
  const value = String(text || args?.[0] || quoted || '').match(/https?:\/\/[^\s<>]+/i)?.[0] || ''
  return value.replace(/[),.!?;:'"\]}>]+$/g, '')
}

const handler = async (m, { conn, text, args, usedPrefix, command }) => {
  const input = getInput(m, text, args)
  if (!input) return m.reply(`Envía o responde a un enlace Uqload.\nEjemplo: *${usedPrefix || '.'}${command || 'uqload'} https://uqload.com/ID*`)

  let parsed
  try { parsed = parseUqloadUrl(input) } catch (error) { return m.reply(`❌ ${error.message}`) }

  if (!global.uqloadActiveDownloads) global.uqloadActiveDownloads = new Set()
  const lockKey = `${m.chat}:${m.sender}`
  if (global.uqloadActiveDownloads.has(lockKey)) return m.reply('⏳ Ya tienes una descarga Uqload activa en este chat.')
  global.uqloadActiveDownloads.add(lockKey)

  const tempDir = path.join(TEMP_ROOT, randomUUID())
  const outputPath = path.join(tempDir, `uqload-${parsed.id}.mp4`)
  let statusKey = null
  const update = async message => {
    if (statusKey) {
      try { await conn.sendMessage(m.chat, { text: message, edit: statusKey }) } catch (_) {}
    }
  }
  try {
    await fs.promises.mkdir(tempDir, { recursive: true })
    const sent = await conn.sendMessage(m.chat, { text: `🔎 Resolviendo Uqload · ID ${parsed.id}…` }, { quoted: m })
    statusKey = sent?.key || null
    const resolved = await resolveUqloadMedia(parsed)
    console.log(`[UQLOAD] Video encontrado · ${resolved.title || parsed.id} · ${resolved.resolution || ''} · URL ocultada`)
    await update('⬇️ Descargando desde Uqload…')
    const stat = await downloadMedia(resolved.mediaUrl, outputPath, parsed.url)
    const sizeMB = (stat.size / 1024 / 1024).toFixed(1)
    const outName = resolved.title && /\.mp4$/i.test(resolved.title) ? resolved.title : `Uqload-${parsed.id}.mp4`
    await conn.sendMessage(m.chat, {
      document: { url: outputPath },
      fileName: outName,
      mimetype: 'video/mp4',
      caption: `✅ Descarga Uqload completada\n📦 Tamaño: ${sizeMB} MB${resolved.resolution ? `\n🎞️ Calidad: ${resolved.resolution}` : ''}`,
    }, { quoted: m })
    console.log(`[UQLOAD] Enviado a WhatsApp · ${outName} · ${sizeMB} MB`)
    await update(`✅ Enviado: ${outName}`)
  } catch (error) {
    console.error(`[UQLOAD] Error · ID ${parsed.id} · ${error?.message || error}`)
    const message = `❌ ${String(error?.message || 'Falló la descarga Uqload.').slice(0, 500)}`
    if (statusKey) await update(message)
    else await m.reply(message)
  } finally {
    global.uqloadActiveDownloads.delete(lockKey)
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

handler.help = ['uqload <enlace>']
handler.tags = ['downloader']
handler.command = /^(uqload|uql)$/i

export default handler
