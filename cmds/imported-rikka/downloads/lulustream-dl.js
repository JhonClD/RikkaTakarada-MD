// lulustream-dl.js — descargador de Lulustream (fork de StreamWish).
//
// Lulustream (lulustream.com, luluvid.*, cdnstream.top, cdnvids.top) es un
// fork de StreamWish con el mismo reproductor P.A.C.K.E.R.-JWPlayer: el HTML
// del embed trae un script empaquetado en base-62 con `links={hls4, hls2,
// ...}`. Por eso la extracción se reutiliza tal cual de streamwish-dl.js
// (`extractStreamWishMedia`); lo único propio es el parseo de URL y la
// descarga (aquí no vale `downloadStreamWishFile`: valida solo hosts
// StreamWish y trae su propio HLS paralelo con limpieza de segmentos
// PNG-wrapped, que no es el camino de este plugin).
//
// Descarga: HLS vía ffmpeg (mp4, copia de códecs, sin recodificar) o mp4
// directo por streaming, ambos con tope de 2 GB. Si ffmpeg falla, el error
// lleva el diagnóstico real de stderr, sin maquillar.

import axios from 'axios'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import ffmpegStatic from 'ffmpeg-static'
import { extractStreamWishMedia } from './streamwish-dl.js'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024 // 2 GB, igual que el resto de descargadores
const DOWNLOAD_TIMEOUT_MS = Math.max(60_000, Number(process.env.LULUSTREAM_TIMEOUT_MS) || 45 * 60_000)
const PAGE_TIMEOUT_MS = 20_000
const MIN_VALID_BYTES = 256 * 1024
const TEMP_ROOT = path.resolve(process.env.LULUSTREAM_TEMP_DIR || path.join(os.tmpdir(), 'rikka-lulustream'))

const HOST_LULUSTREAM = /^(?:lulustream\.com|(?:[a-z0-9-]+\.)?lulustream\.[a-z]{2,12}|(?:[a-z0-9-]+\.)?luluvid\.[a-z]{2,12}|(?:[a-z0-9-]+\.)?luluvdo(?:o)?\.[a-z]{2,12}|cdnstream\.top|cdnvids\.top)$/i

function esHostLulustream(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '')
  return HOST_LULUSTREAM.test(host)
}

export function parseLulustreamUrl(value) {
  const texto = String(value || '').trim()
  if (!texto) throw new Error('Falta el enlace de Lulustream.')
  // Código pelado, sin URL.
  if (/^[A-Za-z0-9]{6,64}$/.test(texto)) {
    return { id: texto, url: `https://lulustream.com/e/${texto}` }
  }
  let url
  try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(texto) ? texto : `https://${texto.replace(/^\/+/, '')}`) } catch (_) {
    throw new Error('El enlace no es una URL válida de Lulustream.')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !esHostLulustream(url.hostname)) {
    throw new Error('Solo acepto enlaces de lulustream.com / luluvid.* / cdnstream.top / cdnvids.top.')
  }
  const partes = url.pathname.split('/').filter(Boolean)
  let id = null
  if (partes.length >= 2 && /^(?:e|d|f|v|w|file|embed|download)$/i.test(partes[0])) id = partes[1]
  else if (partes.length >= 1) id = partes[partes.length - 1]
  id = String(id || '').replace(/\.html?$/i, '')
  if (!id || !/^[A-Za-z0-9_-]{6,64}$/.test(id)) {
    throw new Error('No pude reconocer el identificador del video en el enlace Lulustream.')
  }
  return { id, url: `https://${url.hostname.toLowerCase()}/e/${id}` }
}

/**
 * Extracción: Lulustream usa el mismo P.A.C.K.E.R.-JWPlayer de StreamWish,
 * así que se reutiliza `extractStreamWishMedia` (desempaqueta base-62 y lee
 * `links={hls4, hls2, ...}`). Devuelve `{ url, type, referer }` o null.
 */
export function extractLulustreamMedia(html, pageUrl) {
  return extractStreamWishMedia(html, pageUrl)
}

async function resolverFuente(parsed, signal) {
  const origin = new URL(parsed.url).origin
  const notas = []
  for (const pagina of [`${origin}/e/${parsed.id}`, `${origin}/${parsed.id}`]) {
    try {
      const respuesta = await axios.get(pagina, {
        headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*', Referer: `${origin}/` },
        timeout: PAGE_TIMEOUT_MS,
        maxRedirects: 5,
        signal,
        responseType: 'text',
        validateStatus: (status) => status >= 200 && status < 400,
      })
      const finalUrl = respuesta.request?.res?.responseUrl || pagina
      const medio = extractLulustreamMedia(String(respuesta.data || ''), finalUrl)
      if (medio) return medio
      notas.push(`${pagina}: sin links m3u8/mp4`)
    } catch (error) {
      notas.push(`${pagina}: ${error?.message || error}`)
    }
  }
  throw new Error(`No pude extraer el video de Lulustream (ID ${parsed.id}). ${notas.slice(-3).join(' | ')}`)
}

// ── Descarga ─────────────────────────────────────────────────────────────────

function getFfmpeg() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH
  for (const ruta of ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg']) {
    try { if (fs.existsSync(ruta)) return ruta } catch (_) {}
  }
  if (typeof ffmpegStatic === 'string' && ffmpegStatic) {
    try { if (fs.existsSync(ffmpegStatic)) return ffmpegStatic } catch (_) {}
  }
  return 'ffmpeg'
}

function formatBytes(value) {
  const bytes = Number(value) || 0
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${bytes} B`
}

/**
 * Baja un HLS y lo remuxea a mp4 sin recodificar. Si ffmpeg falla, el error
 * lleva el diagnóstico real de stderr: no se maquilla.
 */
async function descargarHls({ url, referer, salida, signal }) {
  const binario = getFfmpeg()
  const headers = `User-Agent: ${UA}\r\nReferer: ${referer}\r\n`
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-headers', headers,
    '-i', url,
    '-c', 'copy',
    '-bsf:a', 'aac_adtstoasc',
    '-movflags', '+faststart',
    '-fs', String(MAX_DOWNLOAD_BYTES),
    '-f', 'mp4', salida,
  ]
  console.log(`[LULUSTREAM] ffmpeg iniciado · ${binario}`)
  await new Promise((resolver, rechazar) => {
    const hijo = spawn(binario, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    const temporizador = setTimeout(() => { try { hijo.kill('SIGKILL') } catch (_) {} }, DOWNLOAD_TIMEOUT_MS)
    const alAbortar = () => { try { hijo.kill('SIGKILL') } catch (_) {} }
    if (signal) {
      if (signal.aborted) alAbortar()
      else signal.addEventListener('abort', alAbortar, { once: true })
    }
    hijo.stderr.on('data', (trozo) => { stderr = (stderr + trozo.toString()).slice(-4000) })
    hijo.once('error', (error) => {
      clearTimeout(temporizador)
      signal?.removeEventListener?.('abort', alAbortar)
      rechazar(new Error(error?.code === 'ENOENT'
        ? `No encuentro ffmpeg (${binario}). Instala ffmpeg-static o define FFMPEG_PATH; sin él no puedo unir el HLS.`
        : `ffmpeg no pudo arrancar: ${error?.message || error}`))
    })
    hijo.once('close', (codigo, senal) => {
      clearTimeout(temporizador)
      signal?.removeEventListener?.('abort', alAbortar)
      if (signal?.aborted) {
        const error = new Error('Descarga cancelada.')
        error.name = 'AbortError'
        return rechazar(error)
      }
      if (codigo === 0) return resolver()
      const detalle = stderr.trim().replace(/\s+/g, ' ').slice(-700) || 'sin diagnóstico'
      rechazar(new Error(senal
        ? `ffmpeg murió por la señal ${senal}: ${detalle}`
        : `ffmpeg no pudo procesar el HLS (código ${codigo}): ${detalle}`))
    })
  })
}

/** Baja un mp4 directo por streaming, con tope de 2 GB. */
async function descargarDirecto({ url, referer, salida, signal }) {
  const respuesta = await axios.get(url, {
    responseType: 'stream',
    headers: { 'User-Agent': UA, Accept: '*/*', Referer: referer || '' },
    timeout: DOWNLOAD_TIMEOUT_MS,
    maxRedirects: 8,
    signal,
    validateStatus: (status) => status >= 200 && status < 300,
  })
  const tipo = String(respuesta.headers['content-type'] || '').toLowerCase()
  if (/text\/html|application\/json/i.test(tipo)) {
    respuesta.data.destroy()
    throw new Error('Lulustream devolvió una página en lugar del vídeo.')
  }
  const total = Number(respuesta.headers['content-length'] || 0)
  if (total > MAX_DOWNLOAD_BYTES) {
    respuesta.data.destroy()
    throw new Error(`El archivo supera el límite de ${formatBytes(MAX_DOWNLOAD_BYTES)}.`)
  }
  let bytes = 0
  const medidor = new Transform({
    transform(trozo, _codificacion, siguiente) {
      bytes += trozo.length
      if (bytes > MAX_DOWNLOAD_BYTES) return siguiente(new Error(`El archivo supera el límite de ${formatBytes(MAX_DOWNLOAD_BYTES)}.`))
      siguiente(null, trozo)
    },
  })
  try {
    await pipeline(respuesta.data, medidor, fs.createWriteStream(salida, { flags: 'wx' }), { signal })
  } catch (error) {
    await fs.promises.rm(salida, { force: true }).catch(() => {})
    throw error
  }
}

export async function downloadLulustreamFile(inputUrl, outputPath, { signal } = {}) {
  const parsed = parseLulustreamUrl(inputUrl)
  const fuente = await resolverFuente(parsed, signal)
  if (signal?.aborted) {
    const error = new Error('Descarga cancelada.')
    error.name = 'AbortError'
    throw error
  }
  const esHls = fuente.type === 'hls' || /\.m3u8(?:[?#]|$)/i.test(fuente.url)
  if (esHls) {
    await descargarHls({ url: fuente.url, referer: fuente.referer, salida: outputPath, signal })
  } else {
    try {
      await descargarDirecto({ url: fuente.url, referer: fuente.referer, salida: outputPath, signal })
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error
      // Si el "mp4" era en realidad un manifiesto, ffmpeg aún puede salvarlo.
      await descargarHls({ url: fuente.url, referer: fuente.referer, salida: outputPath, signal })
    }
  }
  const archivo = await fs.promises.stat(outputPath)
  if (!archivo.size || archivo.size < MIN_VALID_BYTES) {
    await fs.promises.rm(outputPath, { force: true }).catch(() => {})
    throw new Error('La descarga de Lulustream quedó vacía o incompleta.')
  }
  return { filePath: outputPath, fileSize: archivo.size, extension: '.mp4', mimetype: 'video/mp4' }
}

// ── Handler ──────────────────────────────────────────────────────────────────

function getInput(m, text, args) {
  const quoted = m.quoted?.text || m.quoted?.caption || ''
  const value = String(text || args?.[0] || quoted || '').match(/https?:\/\/[^\s<>]+/i)?.[0] || ''
  return value.replace(/[),.!?;:'"\]}>]+$/g, '')
}

const handler = async (m, { conn, text, args, usedPrefix, command }) => {
  const input = getInput(m, text, args)
  if (!input) return m.reply(`Envía o responde a un enlace Lulustream.\nEjemplo: *${usedPrefix || '.'}${command || 'lulustream'} https://lulustream.com/e/ID*`)

  let parsed
  try { parsed = parseLulustreamUrl(input) } catch (error) { return m.reply(`❌ ${error.message}`) }

  if (!global.lulustreamActiveDownloads) global.lulustreamActiveDownloads = new Set()
  const lockKey = `${m.chat}:${m.sender}`
  if (global.lulustreamActiveDownloads.has(lockKey)) return m.reply('⏳ Ya tienes una descarga Lulustream activa en este chat.')
  global.lulustreamActiveDownloads.add(lockKey)

  const tempDir = path.join(TEMP_ROOT, randomUUID())
  const outputPath = path.join(tempDir, `lulustream-${parsed.id}.mp4`)
  let statusKey = null
  const update = async (message) => {
    if (statusKey) {
      try { await conn.sendMessage(m.chat, { text: message, edit: statusKey }) } catch (_) {}
    }
  }
  try {
    await fs.promises.mkdir(tempDir, { recursive: true })
    console.log(`[LULUSTREAM] Resolviendo enlace · ID ${parsed.id}`)
    const sent = await conn.sendMessage(m.chat, { text: `🔎 Resolviendo Lulustream · ID ${parsed.id}…` }, { quoted: m })
    statusKey = sent?.key || null
    await update('⬇️ Descargando desde Lulustream…')
    const { fileSize } = await downloadLulustreamFile(parsed.url, outputPath)
    const sizeMB = (fileSize / 1024 / 1024).toFixed(1)
    const filename = `Lulustream-${parsed.id}.mp4`
    await conn.sendMessage(m.chat, {
      document: { url: outputPath },
      fileName: filename,
      mimetype: 'video/mp4',
      caption: `✅ Descarga Lulustream completada\n📦 Tamaño: ${sizeMB} MB`,
    }, { quoted: m })
    console.log(`[LULUSTREAM] Enviado a WhatsApp · ${filename} · ${sizeMB} MB`)
    await update(`✅ Enviado: ${filename}`)
  } catch (error) {
    console.error(`[LULUSTREAM] Error · ID ${parsed.id} · ${error?.message || error}`)
    const message = `❌ ${String(error?.message || 'Falló la descarga Lulustream.').slice(0, 500)}`
    if (statusKey) await update(message)
    else await m.reply(message)
  } finally {
    global.lulustreamActiveDownloads.delete(lockKey)
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

handler.help = ['lulustream <enlace>']
handler.tags = ['downloader']
handler.command = /^(lulustream|lulu)$/i

export default handler
