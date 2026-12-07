import axios from 'axios'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

// Netu (hqq.tv).
// NO se encontró ningún mecanismo público verificable para resolver
// Netu/hqq con HTTP plano: búsquedas web y GitHub no dieron un
// endpoint utilizable (ResolveURL con rate-limit). Lo que se sabe es
// que netu.tv/hqq.tv usa un reproductor con tokens calculados en
// JavaScript, por lo que no se resuelve sin ejecutar ese JS (navegador).
// Este plugin es best-effort: busca un mp4/m3u8 directo en el HTML y,
// si la página trae un iframe al embed de hqq, lo sigue y reintenta.
// NO inventa endpoints de API. Si no encuentra medio directo, falla
// con un error claro en español.

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const MAX_DOWNLOAD_BYTES = 2048 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000
const MIN_VALID_BYTES = 256 * 1024
const TEMP_ROOT = path.resolve(process.env.NETU_TEMP_DIR || path.join(os.tmpdir(), 'rikka-netu'))

const NETU_NO_JS_ERROR = 'Netu (hqq) necesita ejecutar JavaScript para generar el token del reproductor; no se puede resolver sin navegador.'

function allowedHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '')
  return host === 'netu.tv' || host.endsWith('.netu.tv') || host === 'hqq.tv' || host.endsWith('.hqq.tv')
    || host === 'netu.ac' || host.endsWith('.netu.ac') || host === 'hqq.ac' || host.endsWith('.hqq.ac')
}

export function parseNetuUrl(value) {
  let url
  try { url = new URL(String(value || '').trim()) } catch (_) {
    throw new Error('El enlace no es una URL válida de Netu.')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port || !allowedHost(url.hostname)) {
    throw new Error('Solo acepto enlaces de netu.tv / hqq.tv / netu.ac / hqq.ac.')
  }
  let id = url.searchParams.get('v') || url.searchParams.get('vid')
  if (!id) {
    const embedPath = url.pathname.match(/^\/e\/([a-z0-9_-]{4,80})(?:\.html)?\/?$/i)
      || url.pathname.match(/^\/([a-z0-9_-]{4,80})(?:\.html)?\/?$/i)
    id = embedPath?.[1] || null
  }
  if (!id) throw new Error('No pude reconocer el identificador del video en el enlace Netu.')
  return { id, url: url.href }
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

// Busca un medio directo en el HTML y, si no lo hay, un iframe al
// embed de hqq para seguirlo. Devuelve { mediaUrl, embedUrl } (uno de
// los dos puede ser null). No lanza: el llamador decide.
export function extractNetuMedia(html, pageUrl) {
  const source = String(html || '').replace(/\\u0026/gi, '&').replace(/\\\//g, '/').replace(/&amp;/gi, '&')
  const titleMatch = source.match(/<title[^>]*>\s*(.+?)\s*<\/title>/i)
  const filename = titleMatch ? sanitizeFilename(titleMatch[1].replace(/<[^>]*>/g, '').trim()) : null

  const direct = source.match(/(?:file|src|source|video_url|url)\s*[:=]\s*["'](https?:\/\/[^"']+\.(?:mp4|m3u8)(?:\?[^"']*)?)["']/i)
    || source.match(/["'](https?:\/\/[^"']+\.(?:mp4|m3u8)(?:\?[^"']*)?)["']/i)
  if (direct) {
    try {
      const mediaUrl = new URL(direct[1])
      if (['http:', 'https:'].includes(mediaUrl.protocol)) return { mediaUrl: mediaUrl.href, embedUrl: null, filename }
    } catch (_) {}
  }

  const iframe = source.match(/<iframe[^>]+src=["']([^"']+)["']/i)
  if (iframe) {
    try {
      const embedUrl = new URL(iframe[1], pageUrl).href
      if (allowedHost(new URL(embedUrl).hostname)) return { mediaUrl: null, embedUrl, filename }
    } catch (_) {}
  }

  const hqqLink = source.match(/["'](https?:\/\/(?:www\.)?hqq\.tv\/[^\s"'<>]+)["']/i)
  if (hqqLink) return { mediaUrl: null, embedUrl: hqqLink[1], filename }

  return { mediaUrl: null, embedUrl: null, filename }
}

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
  return { html: String(response.data || ''), url: response.request?.res?.responseUrl || url }
}

async function resolveNetuMedia(parsed, signal) {
  const { html, url: finalUrl } = await getPage(parsed.url, { signal })
  if (/file not found|video not found|not exist/i.test(html)) throw new Error('El video de Netu no existe o fue eliminado.')
  let extracted = extractNetuMedia(html, finalUrl)
  if (extracted.mediaUrl) return extracted
  if (extracted.embedUrl) {
    const embed = await getPage(extracted.embedUrl, { signal, referer: finalUrl })
    const retry = extractNetuMedia(embed.html, embed.url)
    if (retry.mediaUrl) return { ...retry, filename: retry.filename || extracted.filename }
  }
  throw new Error(NETU_NO_JS_ERROR)
}

async function downloadMedia(mediaUrl, destPath, referer, signal) {
  if (/\.m3u8(?:[?#]|$)/i.test(mediaUrl)) {
    throw new Error('Netu devolvió una lista m3u8 (HLS) y este plugin solo descarga mp4 directo.')
  }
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
    throw new Error('Netu devolvió una página de error, no el archivo de video.')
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
  console.log(`[NETU] Descarga completa · ${formatBytes(stat.size)}`)
  return stat
}

export async function downloadNetuFile(inputUrl, outputPath, { signal } = {}) {
  const parsed = parseNetuUrl(inputUrl)
  const { mediaUrl } = await resolveNetuMedia(parsed, signal)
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
  if (!input) return m.reply(`Envía o responde a un enlace Netu.\nEjemplo: *${usedPrefix || '.'}${command || 'netu'} https://netu.tv/watch_video.php?v=ID*`)

  let parsed
  try { parsed = parseNetuUrl(input) } catch (error) { return m.reply(`❌ ${error.message}`) }

  if (!global.netuActiveDownloads) global.netuActiveDownloads = new Set()
  const lockKey = `${m.chat}:${m.sender}`
  if (global.netuActiveDownloads.has(lockKey)) return m.reply('⏳ Ya tienes una descarga Netu activa en este chat.')
  global.netuActiveDownloads.add(lockKey)

  const tempDir = path.join(TEMP_ROOT, randomUUID())
  const outputPath = path.join(tempDir, `netu-${parsed.id}.mp4`)
  let statusKey = null
  const update = async message => {
    if (statusKey) {
      try { await conn.sendMessage(m.chat, { text: message, edit: statusKey }) } catch (_) {}
    }
  }
  try {
    await fs.promises.mkdir(tempDir, { recursive: true })
    const sent = await conn.sendMessage(m.chat, { text: `🔎 Resolviendo Netu · ID ${parsed.id}…` }, { quoted: m })
    statusKey = sent?.key || null
    const { mediaUrl, filename } = await resolveNetuMedia(parsed)
    console.log(`[NETU] Video encontrado · ${filename || parsed.id} · URL ocultada`)
    await update('⬇️ Descargando desde Netu…')
    const stat = await downloadMedia(mediaUrl, outputPath, parsed.url)
    const sizeMB = (stat.size / 1024 / 1024).toFixed(1)
    const outName = filename && /\.mp4$/i.test(filename) ? filename : `Netu-${parsed.id}.mp4`
    await conn.sendMessage(m.chat, {
      document: { url: outputPath },
      fileName: outName,
      mimetype: 'video/mp4',
      caption: `✅ Descarga Netu completada\n📦 Tamaño: ${sizeMB} MB`,
    }, { quoted: m })
    console.log(`[NETU] Enviado a WhatsApp · ${outName} · ${sizeMB} MB`)
    await update(`✅ Enviado: ${outName}`)
  } catch (error) {
    console.error(`[NETU] Error · ID ${parsed.id} · ${error?.message || error}`)
    const message = `❌ ${String(error?.message || 'Falló la descarga Netu.').slice(0, 500)}`
    if (statusKey) await update(message)
    else await m.reply(message)
  } finally {
    global.netuActiveDownloads.delete(lockKey)
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

handler.help = ['netu <enlace>']
handler.tags = ['downloader']
handler.command = /^(netu|hqq)$/i

export default handler
