import axios from 'axios'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { lookup as mimeLookup } from 'mime-types'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const API_BASE = 'https://api.gofile.io'
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000
const MIN_VALID_BYTES = 256 * 1024
const TEMP_ROOT = path.resolve(process.env.GOFILE_TEMP_DIR || path.join(os.tmpdir(), 'rikka-gofile'))

export function parseGofileUrl(value) {
  let url
  try { url = new URL(String(value || '').trim()) } catch (_) {
    throw new Error('El enlace no es una URL válida de Gofile.')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port || url.hostname.toLowerCase() !== 'gofile.io') {
    throw new Error('Solo acepto enlaces de gofile.io.')
  }
  const pathMatch = url.pathname.match(/^\/d\/([a-z0-9_-]{4,80})\/?$/i)
  if (!pathMatch) throw new Error('No pude reconocer el identificador del archivo en el enlace Gofile.')
  return { id: pathMatch[1], url: url.href }
}

export async function getGofileGuestToken({ signal } = {}) {
  let response
  try {
    response = await axios.post(`${API_BASE}/accounts`, {}, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      timeout: 20_000,
      signal,
      validateStatus: status => status >= 200 && status < 300,
    })
  } catch (error) {
    if (error?.response?.status === 403 || String(error?.message || '').includes('policy')) {
      throw new Error('Gofile bloqueó la creación de la cuenta temporal (403). Prueba de nuevo más tarde o desde otra red.')
    }
    throw new Error(`No pude crear la cuenta temporal de Gofile: ${error?.message || error}`)
  }
  const token = response.data?.data?.token
  if (!token) throw new Error('Gofile no devolvió un token de cuenta temporal.')
  return token
}

export async function getGofileContents(id, token, { signal } = {}) {
  if (!token) throw new Error('Falta el token de Gofile para listar el contenido.')
  let response
  try {
    response = await axios.get(`${API_BASE}/contents/${encodeURIComponent(id)}`, {
      params: { wt: '4fd6sg89', cache: 'true' },
      headers: { 'User-Agent': UA, Accept: 'application/json', Authorization: `Bearer ${token}` },
      timeout: 20_000,
      signal,
      validateStatus: status => status >= 200 && status < 300,
    })
  } catch (error) {
    throw new Error(`No pude listar el contenido de Gofile (ID ${id}): ${error?.response?.data?.status || error?.message || error}`)
  }
  const data = response.data?.data
  if (!data || response.data?.status !== 'ok') throw new Error(`Gofile no devolvió el contenido (ID ${id}). El enlace puede haber expirado.`)
  const children = Object.values(data.children || {})
  if (!children.length) throw new Error(`El enlace de Gofile (ID ${id}) no tiene archivos.`)
  return { id: data.id || id, name: data.name || id, children }
}

export async function getGofileServers({ signal } = {}) {
  const response = await axios.get(`${API_BASE}/servers`, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    timeout: 20_000,
    signal,
    validateStatus: status => status >= 200 && status < 300,
  })
  if (response.data?.status !== 'ok' || !Array.isArray(response.data?.data?.servers)) {
    throw new Error('Gofile no devolvió la lista de servidores.')
  }
  return response.data.data.servers
}

async function downloadStream(mediaUrl, destPath, signal) {
  const response = await axios.get(mediaUrl, {
    responseType: 'stream',
    headers: { 'User-Agent': UA, Accept: '*/*', Referer: 'https://gofile.io/' },
    timeout: DOWNLOAD_TIMEOUT_MS,
    maxRedirects: 5,
    maxContentLength: MAX_DOWNLOAD_BYTES,
    signal,
    validateStatus: status => status >= 200 && status < 300,
  })
  const contentType = String(response.headers['content-type'] || '').toLowerCase()
  if (/text\/html|application\/json|javascript/i.test(contentType)) {
    response.data.destroy()
    throw new Error('Gofile devolvió una página, no el archivo.')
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

export async function downloadGofileFile(inputUrl, outputPath, { signal } = {}) {
  const parsed = parseGofileUrl(inputUrl)
  const token = await getGofileGuestToken({ signal })
  const { children } = await getGofileContents(parsed.id, token, { signal })
  // Si hay varios archivos, prefiero el .mp4; si no, el primero.
  const file = children.find(child => /\.mp4$/i.test(child?.name || '')) || children[0]
  if (!file?.link) throw new Error(`El archivo de Gofile (ID ${parsed.id}) no tiene enlace directo de descarga.`)
  if (Number(file.size || 0) > MAX_DOWNLOAD_BYTES) throw new Error('El archivo supera el límite de 2 GB.')
  const extension = path.extname(file.name || '') || '.mp4'
  const { stat, contentType } = await downloadStream(file.link, outputPath, signal)
  return { filePath: outputPath, fileSize: stat.size, extension, mimetype: mimeLookup(extension) || contentType.split(';')[0] || 'application/octet-stream' }
}

function getInput(m, text, args) {
  const quoted = m.quoted?.text || m.quoted?.caption || ''
  const value = String(text || args?.[0] || quoted || '').match(/https?:\/\/[^\s<>]+/i)?.[0] || ''
  return value.replace(/[),.!?;:'"\]}>]+$/g, '')
}

const handler = async (m, { conn, text, args, usedPrefix, command }) => {
  const input = getInput(m, text, args)
  if (!input) return m.reply(`Envía o responde a un enlace Gofile.\nEjemplo: *${usedPrefix || '.'}${command || 'gofile'} https://gofile.io/d/ID*`)

  let parsed
  try { parsed = parseGofileUrl(input) } catch (error) { return m.reply(`❌ ${error.message}`) }

  if (!global.gofileActiveDownloads) global.gofileActiveDownloads = new Set()
  const lockKey = `${m.chat}:${m.sender}`
  if (global.gofileActiveDownloads.has(lockKey)) return m.reply('⏳ Ya tienes una descarga Gofile activa en este chat.')
  global.gofileActiveDownloads.add(lockKey)

  const tempDir = path.join(TEMP_ROOT, randomUUID())
  const outputPath = path.join(tempDir, `gofile-${parsed.id}.mp4`)
  let statusKey = null
  const update = async message => {
    if (statusKey) {
      try { await conn.sendMessage(m.chat, { text: message, edit: statusKey }) } catch (_) {}
    }
  }
  try {
    await fs.promises.mkdir(tempDir, { recursive: true })
    const sent = await conn.sendMessage(m.chat, { text: `🔎 Resolviendo Gofile · ID ${parsed.id}…` }, { quoted: m })
    statusKey = sent?.key || null
    await update('⬇️ Descargando desde Gofile…')
    const result = await downloadGofileFile(parsed.url, outputPath)
    const sizeMB = (result.fileSize / 1024 / 1024).toFixed(1)
    const filename = `Gofile-${parsed.id}${result.extension}`
    await conn.sendMessage(m.chat, {
      document: { url: outputPath },
      fileName: filename,
      mimetype: result.mimetype,
      caption: `✅ Descarga Gofile completada\n📦 Tamaño: ${sizeMB} MB`,
    }, { quoted: m })
    await update(`✅ Enviado: ${filename}`)
  } catch (error) {
    console.error(`[GOFILE] Error · ID ${parsed.id} · ${error?.message || error}`)
    const message = `❌ ${String(error?.message || 'Falló la descarga Gofile.').slice(0, 500)}`
    if (statusKey) await update(message)
    else await m.reply(message)
  } finally {
    global.gofileActiveDownloads.delete(lockKey)
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

handler.help = ['gofile <enlace>']
handler.tags = ['downloader']
handler.command = /^(gofile|gf)$/i

export default handler
