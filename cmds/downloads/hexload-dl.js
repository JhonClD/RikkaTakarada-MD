import axios from 'axios'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

// Hexload (XFileSharing).
// Mecanismo verificado contra la página real guardada de
// https://hexload.com/embed-dokts1h00xkn (Fool Night ep 1 Latino):
// la página embed trae en su propio JS un POST a
// https://hexload.com/download con form op=download3, id=<id>,
// ajax=1, method_free=1, dataType=json, que responde
// { msg: 'OK', result: { url: '<mp4 directo>' } }.
// El POST en vivo NO se pudo verificar desde este sandbox (la política
// de egress bloquea los POST salientes); la extracción del id y el
// parseo se verificaron contra el HTML guardado.

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const MAX_DOWNLOAD_BYTES = 2048 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000
const MIN_VALID_BYTES = 256 * 1024
const TEMP_ROOT = path.resolve(process.env.HEXLOAD_TEMP_DIR || path.join(os.tmpdir(), 'rikka-hexload'))

function allowedHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '')
  return host === 'hexload.com' || host.endsWith('.hexload.com')
}

export function parseHexloadUrl(value) {
  let url
  try { url = new URL(String(value || '').trim()) } catch (_) {
    throw new Error('El enlace no es una URL válida de Hexload.')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port || !allowedHost(url.hostname)) {
    throw new Error('Solo acepto enlaces de hexload.com.')
  }
  const pathMatch = url.pathname.match(/^\/(?:embed-)?([a-z0-9_-]{4,80})(?:\.html)?\/?$/i)
  if (!pathMatch) throw new Error('No pude reconocer el identificador del video en el enlace Hexload.')
  return { id: pathMatch[1], url: url.href }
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

// Extrae del HTML de la página embed el id que el JS propio de Hexload
// envía en el POST a /download (op=download3), el nombre del archivo
// del <title> y, si la página ya trae un mp4 directo, esa URL.
export function extractHexloadMedia(html, pageUrl) {
  const source = String(html || '').replace(/\\u0026/gi, '&').replace(/\\\//g, '/').replace(/&amp;/gi, '&')
  const titleMatch = source.match(/<title[^>]*>\s*Hexload\s*-\s*(.+?)\s*<\/title>/i)
  const filename = titleMatch ? sanitizeFilename(titleMatch[1]) : null

  // El JS de la página: $.ajax({ type: 'POST', url: 'https://hexload.com/download',
  // data: { op: 'download3', id: "dokts1h00xkn", ajax: '1', method_free: '1', ... } })
  const downloadBlock = source.match(/op\s*:\s*['"]download3['"][\s\S]{0,400}?id\s*:\s*["']([a-z0-9_-]{4,80})["']/i)
    || source.match(/id\s*:\s*["']([a-z0-9_-]{4,80})["'][\s\S]{0,400}?op\s*:\s*['"]download3['"]/i)
  if (downloadBlock) return { id: downloadBlock[1], filename, mediaUrl: null }

  // Fallback: la página ya trae el mp4 directo (p. ej. file: "...mp4").
  const direct = source.match(/(?:file|src|source|video_url)\s*[:=]\s*["'](https?:\/\/[^"']+\.mp4(?:\?[^"']*)?)["']/i)
  if (direct) {
    try {
      const url = new URL(direct[1])
      if (url.protocol === 'https:') return { id: null, filename, mediaUrl: url.href }
    } catch (_) {}
  }

  throw new Error('No pude extraer el identificador de descarga de Hexload. El formato de esa página puede haber cambiado.')
}

async function resolveHexloadMedia(id, inputUrl, signal) {
  const embedUrl = inputUrl.includes(`/embed-${id}`) ? inputUrl : `https://hexload.com/embed-${id}`
  const response = await axios.get(embedUrl, {
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*' },
    timeout: 20_000,
    maxRedirects: 5,
    maxContentLength: 5 * 1024 * 1024,
    responseType: 'text',
    signal,
    validateStatus: status => status >= 200 && status < 400,
  })
  const finalUrl = response.request?.res?.responseUrl || embedUrl
  if (!allowedHost(new URL(finalUrl).hostname)) throw new Error('Hexload redirigió a un host no permitido.')
  const html = String(response.data || '')
  if (/file not found|no such file|deleted/i.test(html)) throw new Error('El video de Hexload no existe o fue eliminado.')
  const extracted = extractHexloadMedia(html, finalUrl)
  if (extracted.mediaUrl) return extracted

  const fileId = extracted.id || id
  const body = new URLSearchParams({ op: 'download3', id: fileId, ajax: '1', method_free: '1' })
  const download = await axios.post('https://hexload.com/download', body.toString(), {
    headers: {
      'User-Agent': UA,
      Accept: 'application/json, text/javascript, */*; q=0.01',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      Referer: finalUrl,
      Origin: 'https://hexload.com',
    },
    timeout: 20_000,
    maxRedirects: 5,
    maxContentLength: 5 * 1024 * 1024,
    signal,
    validateStatus: status => status >= 200 && status < 400,
  })
  const data = typeof download.data === 'string' ? JSON.parse(download.data) : download.data
  if (!data || data.msg !== 'OK' || !data.result?.url) {
    throw new Error(`Hexload no devolvió el enlace directo (respuesta: ${JSON.stringify(data || {}).slice(0, 200)}).`)
  }
  let mediaUrl
  try { mediaUrl = new URL(String(data.result.url)) } catch (_) {
    throw new Error('Hexload devolvió un enlace directo inválido.')
  }
  if (!['http:', 'https:'].includes(mediaUrl.protocol) || !/\.mp4(?:[?#]|$)/i.test(mediaUrl.pathname)) {
    throw new Error('Hexload devolvió un enlace que no es un mp4 directo.')
  }
  return { id: fileId, filename: extracted.filename, mediaUrl: mediaUrl.href }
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
    throw new Error('Hexload devolvió una página de error, no el archivo de video.')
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
  console.log(`[HEXLOAD] Descarga completa · ${formatBytes(stat.size)}`)
  return stat
}

export async function downloadHexloadFile(inputUrl, outputPath, { signal } = {}) {
  const parsed = parseHexloadUrl(inputUrl)
  const { mediaUrl } = await resolveHexloadMedia(parsed.id, parsed.url, signal)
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
  if (!input) return m.reply(`Envía o responde a un enlace Hexload.\nEjemplo: *${usedPrefix || '.'}${command || 'hexload'} https://hexload.com/embed-ID*`)

  let parsed
  try { parsed = parseHexloadUrl(input) } catch (error) { return m.reply(`❌ ${error.message}`) }

  if (!global.hexloadActiveDownloads) global.hexloadActiveDownloads = new Set()
  const lockKey = `${m.chat}:${m.sender}`
  if (global.hexloadActiveDownloads.has(lockKey)) return m.reply('⏳ Ya tienes una descarga Hexload activa en este chat.')
  global.hexloadActiveDownloads.add(lockKey)

  const tempDir = path.join(TEMP_ROOT, randomUUID())
  const outputPath = path.join(tempDir, `hexload-${parsed.id}.mp4`)
  let statusKey = null
  const update = async message => {
    if (statusKey) {
      try { await conn.sendMessage(m.chat, { text: message, edit: statusKey }) } catch (_) {}
    }
  }
  try {
    await fs.promises.mkdir(tempDir, { recursive: true })
    const sent = await conn.sendMessage(m.chat, { text: `🔎 Resolviendo Hexload · ID ${parsed.id}…` }, { quoted: m })
    statusKey = sent?.key || null
    const { mediaUrl, filename } = await resolveHexloadMedia(parsed.id, parsed.url)
    console.log(`[HEXLOAD] Video encontrado · ${filename || parsed.id} · URL ocultada`)
    await update('⬇️ Descargando desde Hexload…')
    const stat = await downloadMedia(mediaUrl, outputPath, parsed.url)
    const sizeMB = (stat.size / 1024 / 1024).toFixed(1)
    const outName = filename && /\.mp4$/i.test(filename) ? filename : `Hexload-${parsed.id}.mp4`
    await conn.sendMessage(m.chat, {
      document: { url: outputPath },
      fileName: outName,
      mimetype: 'video/mp4',
      caption: `✅ Descarga Hexload completada\n📦 Tamaño: ${sizeMB} MB`,
    }, { quoted: m })
    console.log(`[HEXLOAD] Enviado a WhatsApp · ${outName} · ${sizeMB} MB`)
    await update(`✅ Enviado: ${outName}`)
  } catch (error) {
    console.error(`[HEXLOAD] Error · ID ${parsed.id} · ${error?.message || error}`)
    const message = `❌ ${String(error?.message || 'Falló la descarga Hexload.').slice(0, 500)}`
    if (statusKey) await update(message)
    else await m.reply(message)
  } finally {
    global.hexloadActiveDownloads.delete(lockKey)
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

handler.help = ['hexload <enlace>']
handler.tags = ['downloader']
handler.command = /^(hexload|hex)$/i

export default handler
