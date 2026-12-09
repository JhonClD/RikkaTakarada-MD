import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import ffmpegPath from 'ffmpeg-static'
import { extractM3u8 } from '../../../src/rikka-support/libraries/js-unpack.cjs'

// Uqload — VERIFICADO en vivo (2026-12-07) con el enlace real de
// VerAnimes: https://uqload.is/embed-3f4t7cvoizkb.html
// (Black Clover ep 24):
// 1. GET la página embed (301 uqload.is → uqload.vc) con UA de
//    navegador y Referer de VerAnimes.
// 2. La página trae UN bloque P.A.C.K.E.R. eval(function(p,a,c,k,e,d))
//    que al desempaquetar revela `jwplayer(...).setup({sources:[{file:
//    "https://strmN.uqload.vc/.../master.m3u8?..."}]})`.
// 3. GET el master.m3u8 → variante única (640x360 en la prueba;
//    token válido 4 h, e=14400). Los segmentos aceptan Range y no
//    piden Referer.
// 4. Remux con ffmpeg -c copy a .mp4 (sin re-codificar).
//
// El flujo XFileSharing documentado en uqload.py (GET /{id} →
// GET /d/{id} tabla de calidades → form F1 → POST → mp4 directo)
// NO se cumple en la página real: la /d/ no trae filas <tr> y el
// extractor de calidades fallaba. No usarlo.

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

// De un master.m3u8 elige la variante con mayor BANDWIDTH; si no hay
// variantes, devuelve el propio master.
export function pickUqloadVariant(masterText, masterUrl) {
  const text = String(masterText || '')
  const lines = text.split(/\r?\n/).map(l => l.trim())
  let best = null
  for (let i = 0; i < lines.length; i += 1) {
    const info = lines[i].match(/^#EXT-X-STREAM-INF:(.*)$/)
    if (!info) continue
    let uri = ''
    for (let j = i + 1; j < lines.length; j += 1) {
      if (!lines[j] || lines[j].startsWith('#')) continue
      uri = lines[j]
      break
    }
    if (!uri) continue
    const bandwidth = Number((info[1].match(/BANDWIDTH=(\d+)/) || [])[1] || 0)
    const resolution = (info[1].match(/RESOLUTION=([0-9x]+)/) || [])[1] || ''
    if (!best || bandwidth > best.bandwidth) {
      best = { url: new URL(uri, masterUrl).href, bandwidth, resolution }
    }
  }
  return best || { url: masterUrl, bandwidth: 0, resolution: '' }
}

// Extrae el master.m3u8 de la página embed (HTML crudo o packed).
export function extractUqloadMedia(html, pageUrl) {
  if (/No such file|File Not Found/i.test(String(html || ''))) {
    throw new Error('El video de Uqload no existe o fue eliminado.')
  }
  const masterUrl = extractM3u8(html, pageUrl)
  if (!masterUrl) throw new Error('No pude encontrar el video (m3u8) en la página de Uqload.')
  return { mediaUrl: masterUrl }
}

async function fetchText(url, { signal, referer } = {}) {
  const response = await globalThis.fetch(url, {
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,*/*',
      ...(referer ? { Referer: referer } : {}),
    },
    redirect: 'follow',
    signal,
  })
  if (!response.ok) throw new Error(`Uqload respondió HTTP ${response.status} en ${url}.`)
  return { text: await response.text(), url: response.url }
}

async function resolveUqloadMedia(parsed, { signal, referer } = {}) {
  const { text: html, url: pageUrl } = await fetchText(parsed.url, { signal, referer })
  if (!allowedHost(new URL(pageUrl).hostname)) throw new Error('Uqload redirigió a un host no permitido.')
  const { mediaUrl: masterUrl } = extractUqloadMedia(html, pageUrl)
  const { text: masterText } = await fetchText(masterUrl, { signal, referer: pageUrl })
  const variant = pickUqloadVariant(masterText, masterUrl)
  const titleMatch = html.match(/<title[^>]*>\s*(.*?)\s*<\/title>/is)
  const title = titleMatch ? sanitizeFilename(titleMatch[1].replace(/<[^>]*>/g, '').trim()) : null
  return { mediaUrl: variant.url, title, resolution: variant.resolution, referer: pageUrl }
}

// Descarga HLS sin depender de la pila HTTP de ffmpeg: baja los
// segmentos con fetch (la misma ruta que ya funciona) y hace el
// remux local con ffmpeg -c copy. El binario ffmpeg-static del repo
// da segfault al leer HLS por HTTPS en el sandbox (tras el aviso
// "No trailing CRLF found in HTTP header"); con entrada local
// funciona bien, y así el flujo es idéntico en sandbox y en host.
async function downloadHlsToMp4(mediaUrl, destPath, referer, signal) {
  if (!ffmpegPath) throw new Error('ffmpeg no está disponible en este host.')
  const { text: playlistText } = await fetchText(mediaUrl, { signal, referer })
  const lines = playlistText.split(/\r?\n/)
  const segments = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    segments.push(new URL(trimmed, mediaUrl).href)
  }
  if (!segments.length) throw new Error('La lista HLS de Uqload no trae segmentos.')
  const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rikka-uqload-hls-'))
  try {
    let bytes = 0
    const playlistLines = []
    for (let i = 0; i < segments.length; i += 1) {
      if (signal?.aborted) throw new Error('Descarga cancelada.')
      const segUrl = segments[i]
      const fileName = `seg-${String(i).padStart(5, '0')}.ts`
      const response = await globalThis.fetch(segUrl, {
        headers: { 'User-Agent': UA, Referer: referer },
        signal,
      })
      if (!response.ok) throw new Error(`Uqload respondió HTTP ${response.status} en un segmento (${i + 1}/${segments.length}).`)
      const buf = Buffer.from(await response.arrayBuffer())
      bytes += buf.length
      if (bytes > MAX_DOWNLOAD_BYTES) throw new Error(`El video supera el límite de ${Math.round(MAX_DOWNLOAD_BYTES / 1024 / 1024)} MB.`)
      await fs.promises.writeFile(path.join(workDir, fileName), buf)
    }
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) { playlistLines.push(line); continue }
      const index = segments.indexOf(new URL(trimmed, mediaUrl).href)
      playlistLines.push(index >= 0 ? `seg-${String(index).padStart(5, '0')}.ts` : line)
    }
    const localPlaylist = path.join(workDir, 'playlist.m3u8')
    await fs.promises.writeFile(localPlaylist, playlistLines.join('\n'))
    const args = ['-i', localPlaylist, '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart', '-y', destPath]
    await new Promise((resolve, reject) => {
      const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] })
      let stderr = ''
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('ffmpeg tardó demasiado (timeout).')) }, DOWNLOAD_TIMEOUT_MS)
      child.stderr.on('data', chunk => { if (stderr.length < 4000) stderr += chunk })
      child.on('error', error => { clearTimeout(timer); reject(error) })
      child.on('close', code => {
        clearTimeout(timer)
        if (code === 0) resolve()
        else reject(new Error(`ffmpeg falló (código ${code}): ${stderr.trim().slice(-300) || 'sin salida'}`))
      })
      if (signal) signal.addEventListener('abort', () => { child.kill('SIGKILL'); reject(new Error('Descarga cancelada.')) }, { once: true })
    })
  } finally {
    await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
  const stat = await fs.promises.stat(destPath)
  if (stat.size < MIN_VALID_BYTES) {
    await fs.promises.rm(destPath, { force: true })
    throw new Error('El archivo recibido parece incompleto o no es un video válido.')
  }
  console.log(`[UQLOAD] Descarga completa · ${formatBytes(stat.size)}`)
  return stat
}

export async function downloadUqloadFile(inputUrl, outputPath, { signal, referer } = {}) {
  const parsed = parseUqloadUrl(inputUrl)
  // Sin Referer explícito (nidl no lo pasa), usar VerAnimes: de ahí
  // salen estos enlaces.
  const resolved = await resolveUqloadMedia(parsed, { signal, referer: referer || 'https://wwv.veranimes.net/' })
  const file = await downloadHlsToMp4(resolved.mediaUrl, outputPath, resolved.referer, signal)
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
    const resolved = await resolveUqloadMedia(parsed, {})
    console.log(`[UQLOAD] Video encontrado · ${resolved.title || parsed.id} · ${resolved.resolution || ''} · URL ocultada`)
    await update('⬇️ Descargando desde Uqload…')
    const stat = await downloadHlsToMp4(resolved.mediaUrl, outputPath, resolved.referer)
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
