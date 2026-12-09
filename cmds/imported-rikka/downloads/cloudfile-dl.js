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
const TEMP_ROOT = path.resolve(process.env.CLOUDFILE_TEMP_DIR || path.join(os.tmpdir(), 'rikka-cloudfile'))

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
  // La página trae UNA cadena hex larga (≥200 chars) que XOR 0x7a por
  // byte revela el mp4 directo:
  // https://fsNN.1cloudfile.com/<id>/<archivo>.mp4?download_token=<64 hex>
  // El window.open de la página apunta a un acortador de anuncios
  // (widklc.it.com), NO al archivo: no seguirlo.
  for (const match of source.matchAll(/"([0-9a-f]{200,})"/gi)) {
    try {
      const decoded = Buffer.from(Buffer.from(match[1], 'hex').map(b => b ^ 0x7a)).toString('utf8')
      const url = new URL(decoded)
      if (url.protocol === 'https:' && /\.1cloudfile\.com$/i.test(url.hostname) && /\.mp4(?:[?#]|$)/i.test(url.pathname)) {
        const fileName = decodeURIComponent(url.pathname.split('/').pop() || '') || ''
        return { id, mediaUrl: url.href, fileName }
      }
    } catch (_) {}
  }
  throw new Error(`No encontré el enlace directo de 1CloudFile (ID ${id || 'desconocido'}). La página puede haber cambiado de formato.`)
}

async function downloadStream(mediaUrl, destPath, referer, signal, cookies) {
  const response = await axios.get(mediaUrl, {
    responseType: 'stream',
    headers: {
      'User-Agent': UA,
      Accept: '*/*',
      Referer: referer,
      ...(cookies ? { Cookie: cookies } : {}),
    },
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
  const { mediaUrl, fileName } = extractCloudfileMedia(String(response.data || ''), pageUrl)
  // El mp4 directo exige las cookies de la landing + Referer.
  const cookies = (response.headers?.['set-cookie'] || []).map(c => String(c).split(';')[0]).join('; ')
  const { stat, contentType } = await downloadStream(mediaUrl, outputPath, pageUrl, signal, cookies)
  const extension = path.extname(new URL(mediaUrl).pathname) || (fileName && path.extname(fileName)) || '.mp4'
  return { filePath: outputPath, fileSize: stat.size, extension, mimetype: mimeLookup(extension) || contentType.split(';')[0] || 'video/mp4' }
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
