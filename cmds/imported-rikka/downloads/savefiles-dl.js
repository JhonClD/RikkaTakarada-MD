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
const TEMP_ROOT = path.resolve(process.env.SAVEFILES_TEMP_DIR || path.join(os.tmpdir(), 'rikka-savefiles'))
const BLOCKED_MESSAGE = 'Savefiles bloqueó la petición (TLS/403): el sitio rechaza la conexión desde este servidor. Prueba de nuevo más tarde o desde otra red.'
// API oficial de Savefiles (documentación pública): sin Cloudflare.
// GET https://savefiles.com/api/file/direct_link?key={KEY}&file_code={code}
// → { status: 200, result: { url: "<mp4 directo>", ... } }.
// Sin clave no se puede verificar en vivo; la clave se lee de env.
const SAVEFILES_API_BASE = 'https://savefiles.com/api/file/direct_link'

async function resolveSavefilesViaApi(code, signal) {
  const apiKey = String(process.env.SAVEFILES_API_KEY || '').trim()
  if (!apiKey) return null
  let response
  try {
    response = await axios.get(SAVEFILES_API_BASE, {
      params: { key: apiKey, file_code: code },
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      timeout: 20_000,
      signal,
      validateStatus: status => status >= 200 && status < 500,
    })
  } catch (error) {
    throw new Error(`La API de Savefiles no respondió: ${error?.message || error}`)
  }
  const data = response.data || {}
  const url = data?.result?.url || data?.url || null
  if (response.status !== 200 || !url) {
    throw new Error(`La API de Savefiles no devolvió el enlace directo (HTTP ${response.status}: ${String(data?.msg || data?.status || 'sin detalle').slice(0, 120)}). Revisa la clave SAVEFILES_API_KEY.`)
  }
  return url
}

function allowedHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '')
  return host === 'savefiles.com' || host.endsWith('.savefiles.com')
}

function isBlockedError(error) {
  const code = String(error?.code || '')
  const message = String(error?.message || '').toLowerCase()
  return (
    error?.response?.status === 403 ||
    ['ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'EPROTO', 'ERR_TLS', 'ERR_BAD_RESPONSE'].includes(code) ||
    /tls|ssl|alert|close notify|socket hang up|403|forbidden|host in options\.headers/i.test(message)
  )
}

export function parseSavefilesUrl(value) {
  let url
  try { url = new URL(String(value || '').trim()) } catch (_) {
    throw new Error('El enlace no es una URL válida de Savefiles.')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port || !allowedHost(url.hostname)) {
    throw new Error('Solo acepto enlaces de savefiles.com.')
  }
  const pathMatch = url.pathname.match(/^\/(?:e|d)\/([a-z0-9_-]{4,80})\/?$/i)
  if (!pathMatch) throw new Error('No pude reconocer el identificador del archivo en el enlace Savefiles.')
  return { id: pathMatch[1], url: url.href }
}

export function extractSavefilesMedia(html, pageUrl) {
  const source = String(html || '').replace(/\\u0026/gi, '&').replace(/\\\//g, '/').replace(/&amp;/gi, '&')
  const id = (() => { try { return parseSavefilesUrl(pageUrl).id } catch (_) { return '' } })()

  // Enlaces directos de video (XFileSharing suele exponer el mp4/m3u8 en el reproductor).
  const patterns = [
    /(?:file|src|source|video_url)\s*[:=]\s*["'](https?:\/\/[^"']+\.(?:mp4|m3u8|mkv|webm)(?:\?[^"']*)?)["']/ig,
    /https?:\/\/[^"'\s<>]+\.(?:mp4|m3u8)(?:\?[^"'\s<>]*)?/ig,
  ]
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const raw = match[1] || match[0]
      try {
        const url = new URL(raw)
        if (url.protocol === 'https:' && /\.(?:mp4|m3u8)(?:[?#]|$)/i.test(url.pathname + url.search)) {
          return { id, mediaUrl: url.href, form: null }
        }
      } catch (_) {}
    }
  }

  // Formulario de descarga XFileSharing (op/id/mode/hash/rand): se resuelve con POST.
  const formMatch = source.match(/<form[^>]*?(?:name=["']?F1["']?|action=["'][^"']*["'])?[^>]*>([\s\S]{0,4000}?)<\/form>/i)
  const formHtml = formMatch ? formMatch[0] : source
  const hidden = {}
  for (const input of formHtml.matchAll(/<input[^>]*type=["']?hidden["']?[^>]*>/gi)) {
    const name = input[0].match(/name=["']([^"']+)["']/i)?.[1]
    const value = input[0].match(/value=["']([^"']*)["']/i)?.[1] ?? ''
    if (name) hidden[name] = value
  }
  if (hidden.op && hidden.id) {
    const action = formMatch?.[0].match(/action=["']([^"']+)["']/i)?.[1]
    return { id, mediaUrl: null, form: { action: action ? new URL(action, pageUrl).href : pageUrl, fields: hidden } }
  }

  throw new Error(`No pude extraer el archivo de Savefiles (ID ${id || 'desconocido'}). La página puede tener temporizador o haber cambiado de formato.`)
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
    throw new Error('Savefiles devolvió una página, no el archivo de video.')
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
    throw new Error('El archivo recibido parece incompleto o no es un video válido.')
  }
  return { stat, contentType }
}

export async function downloadSavefilesFile(inputUrl, outputPath, { signal } = {}) {
  const parsed = parseSavefilesUrl(inputUrl)
  // Con clave de API (env SAVEFILES_API_KEY) la web no hace falta.
  const apiUrl = await resolveSavefilesViaApi(parsed.id, signal)
  if (apiUrl) {
    const { stat, contentType } = await downloadStream(apiUrl, outputPath, 'https://savefiles.com/', signal)
    const extension = path.extname(new URL(apiUrl).pathname) || '.mp4'
    return { filePath: outputPath, fileSize: stat.size, extension, mimetype: mimeLookup(extension) || contentType.split(';')[0] || 'video/mp4' }
  }
  const embedUrl = `https://savefiles.com/e/${parsed.id}`
  const downloadUrl = `https://savefiles.com/d/${parsed.id}`
  let lastError
  for (const pageUrl of [embedUrl, downloadUrl]) {
    try {
      const response = await axios.get(pageUrl, {
        headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*', Referer: 'https://savefiles.com/' },
        timeout: 20_000,
        maxRedirects: 5,
        maxContentLength: 5 * 1024 * 1024,
        responseType: 'text',
        signal,
        validateStatus: status => status >= 200 && status < 400,
      })
      const html = String(response.data || '')
      let extracted
      try { extracted = extractSavefilesMedia(html, pageUrl) } catch (error) { lastError = error; continue }
      if (extracted.mediaUrl) {
        const { stat, contentType } = await downloadStream(extracted.mediaUrl, outputPath, pageUrl, signal)
        const extension = path.extname(new URL(extracted.mediaUrl).pathname) || '.mp4'
        return { filePath: outputPath, fileSize: stat.size, extension, mimetype: mimeLookup(extension) || contentType.split(';')[0] || 'video/mp4' }
      }
      if (extracted.form) {
        const form = new URLSearchParams({ ...extracted.form.fields, op: 'download1' })
        const post = await axios.post(extracted.form.action, form.toString(), {
          headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded', Referer: pageUrl },
          timeout: 20_000,
          maxRedirects: 5,
          maxContentLength: 5 * 1024 * 1024,
          responseType: 'text',
          signal,
          validateStatus: status => status >= 200 && status < 400,
        })
        const retry = extractSavefilesMedia(String(post.data || ''), extracted.form.action)
        if (!retry.mediaUrl) throw new Error('Savefiles no devolvió el enlace directo tras enviar el formulario.')
        const { stat, contentType } = await downloadStream(retry.mediaUrl, outputPath, extracted.form.action, signal)
        const extension = path.extname(new URL(retry.mediaUrl).pathname) || '.mp4'
        return { filePath: outputPath, fileSize: stat.size, extension, mimetype: mimeLookup(extension) || contentType.split(';')[0] || 'video/mp4' }
      }
    } catch (error) {
      lastError = error
      if (isBlockedError(error)) throw new Error(BLOCKED_MESSAGE)
    }
  }
  throw lastError || new Error('No pude abrir la página de Savefiles.')
}

function getInput(m, text, args) {
  const quoted = m.quoted?.text || m.quoted?.caption || ''
  const value = String(text || args?.[0] || quoted || '').match(/https?:\/\/[^\s<>]+/i)?.[0] || ''
  return value.replace(/[),.!?;:'"\]}>]+$/g, '')
}

const handler = async (m, { conn, text, args, usedPrefix, command }) => {
  const input = getInput(m, text, args)
  if (!input) return m.reply(`Envía o responde a un enlace Savefiles.\nEjemplo: *${usedPrefix || '.'}${command || 'savefiles'} https://savefiles.com/e/ID*`)

  let parsed
  try { parsed = parseSavefilesUrl(input) } catch (error) { return m.reply(`❌ ${error.message}`) }

  if (!global.savefilesActiveDownloads) global.savefilesActiveDownloads = new Set()
  const lockKey = `${m.chat}:${m.sender}`
  if (global.savefilesActiveDownloads.has(lockKey)) return m.reply('⏳ Ya tienes una descarga Savefiles activa en este chat.')
  global.savefilesActiveDownloads.add(lockKey)

  const tempDir = path.join(TEMP_ROOT, randomUUID())
  const outputPath = path.join(tempDir, `savefiles-${parsed.id}.mp4`)
  let statusKey = null
  const update = async message => {
    if (statusKey) {
      try { await conn.sendMessage(m.chat, { text: message, edit: statusKey }) } catch (_) {}
    }
  }
  try {
    await fs.promises.mkdir(tempDir, { recursive: true })
    const sent = await conn.sendMessage(m.chat, { text: `🔎 Resolviendo Savefiles · ID ${parsed.id}…` }, { quoted: m })
    statusKey = sent?.key || null
    await update('⬇️ Descargando desde Savefiles…')
    const result = await downloadSavefilesFile(parsed.url, outputPath)
    const sizeMB = (result.fileSize / 1024 / 1024).toFixed(1)
    const filename = `Savefiles-${parsed.id}${result.extension}`
    await conn.sendMessage(m.chat, {
      document: { url: outputPath },
      fileName: filename,
      mimetype: result.mimetype,
      caption: `✅ Descarga Savefiles completada\n📦 Tamaño: ${sizeMB} MB`,
    }, { quoted: m })
    await update(`✅ Enviado: ${filename}`)
  } catch (error) {
    console.error(`[SAVEFILES] Error · ID ${parsed.id} · ${error?.message || error}`)
    const message = `❌ ${String(error?.message || 'Falló la descarga Savefiles.').slice(0, 500)}`
    if (statusKey) await update(message)
    else await m.reply(message)
  } finally {
    global.savefilesActiveDownloads.delete(lockKey)
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

handler.help = ['savefiles <enlace>']
handler.tags = ['downloader']
handler.command = /^(savefiles|savefile|sf)$/i

export default handler
