// filemoon-dl.js — descargador de https://filemoon.sx (y mirrors filemoon.*).
//
// Filemoon corre sobre la misma plataforma que Byse: la página `/e/{id}` es
// solo un cascarón y las fuentes reales salen de su API. El flujo completo
// (documentado por el servicio filemoon de GDYeflix) es:
//
//   details → settings → captcha (PoW) → captcha/verify → challenge →
//   attest (firma ECDSA P-256 del nonce) → embed/playback (AES-256-GCM)
//
// El PoW y el descifrado del playback se reutilizan de byse-dl.js
// (`resolverPow`, `descifrarPlayback`): es el mismo hash propio de 512
// palabras y el mismo esquema de `key_parts`.
// El resultado suele ser un `master.m3u8`, así que el HLS se baja y se
// remuxea con ffmpeg (mp4, copia de códecs, sin recodificar). Si ffmpeg
// falla, el error se muestra tal cual: algunos segmentos vienen
// PNG-wrapped y no hay forma honesta de maquillar ese fallo.
//
// Fallback viejo: si la API no responde, se busca `file: "...m3u8"` (o
// `.mp4`) directamente en el HTML del embed.

import axios from 'axios'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID, randomBytes, generateKeyPairSync, sign as firmar } from 'node:crypto'
import { spawn } from 'node:child_process'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import ffmpegStatic from 'ffmpeg-static'
import { descifrarPlayback, resolverPow } from './byse-dl.js'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024 // 2 GB, igual que el resto de descargadores
const DOWNLOAD_TIMEOUT_MS = Math.max(60_000, Number(process.env.FILEMOON_TIMEOUT_MS) || 45 * 60_000)
const API_TIMEOUT_MS = 20_000
const MIN_VALID_BYTES = 256 * 1024
const TEMP_ROOT = path.resolve(process.env.FILEMOON_TEMP_DIR || path.join(os.tmpdir(), 'rikka-filemoon'))

const HOST_FILEMOON = /^(?:filemoon\.sx|filemoon\.to|filemoon\.[a-z]{2,12}|[a-z0-9-]+\.filemoon\.[a-z]{2,12})$/i

function esHostFilemoon(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '')
  return HOST_FILEMOON.test(host)
}

export function parseFilemoonUrl(value) {
  const texto = String(value || '').trim()
  if (!texto) throw new Error('Falta el enlace de Filemoon.')
  // Código pelado, sin URL.
  if (/^[A-Za-z0-9]{6,32}$/.test(texto)) {
    return { id: texto, url: `https://filemoon.sx/e/${texto}` }
  }
  let url
  try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(texto) ? texto : `https://${texto.replace(/^\/+/, '')}`) } catch (_) {
    throw new Error('El enlace no es una URL válida de Filemoon.')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !esHostFilemoon(url.hostname)) {
    throw new Error('Solo acepto enlaces de filemoon.sx / filemoon.to (o sus mirrors filemoon.*).')
  }
  const partes = url.pathname.split('/').filter(Boolean)
  let id = null
  if (partes.length >= 2 && /^(?:e|d)$/i.test(partes[0])) id = partes[1]
  else if (partes.length >= 1) id = partes[partes.length - 1]
  id = String(id || '').replace(/\.html?$/i, '')
  if (!id || !/^[A-Za-z0-9_-]{4,64}$/.test(id)) {
    throw new Error('No pude reconocer el identificador del video en el enlace Filemoon.')
  }
  return { id, url: `https://${url.hostname.toLowerCase()}/e/${id}` }
}

function limpiarUrl(valor, base) {
  const limpio = String(valor || '').replace(/\\u0026/gi, '&').replace(/\\\//g, '/').replace(/&amp;/gi, '&').trim()
  try { return new URL(limpio, base).href } catch (_) { return null }
}

/**
 * Fallback viejo: busca `file: "...m3u8"` (o `.mp4`) en el HTML del embed.
 * Devuelve `{ url, type, referer }` o null si no hay nada.
 */
export function extractFilemoonMedia(html, pageUrl) {
  const fuente = String(html || '').replace(/\\u0026/gi, '&').replace(/\\\//g, '/')
  const referer = (() => { try { return new URL(pageUrl).origin + '/' } catch (_) { return '' } })()
  for (const patron of [
    /file\s*:\s*["']([^"']+\.m3u8[^"']*)["']/i,
    /["'](https?:\/\/[^"'\s]+\.m3u8[^"'\s]*)["']/i,
    /file\s*:\s*["']([^"']+\.mp4[^"']*)["']/i,
    /["'](https?:\/\/[^"'\s]+\.mp4[^"'\s]*)["']/i,
  ]) {
    const coincidencia = fuente.match(patron)
    const url = coincidencia?.[1] ? limpiarUrl(coincidencia[1], pageUrl) : null
    if (url) return { url, type: /\.m3u8(?:[?#]|$)/i.test(url) ? 'hls' : 'mp4', referer }
  }
  return null
}

function aB64url(buffer) {
  return Buffer.from(buffer).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function cabecerasApi(origin, referer, extra = {}) {
  return {
    'User-Agent': UA,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'es-419,es;q=0.9,en;q=0.8',
    'X-Requested-With': 'XMLHttpRequest',
    ...(referer ? { Referer: referer } : {}),
    ...(origin ? { Origin: origin } : {}),
    ...extra,
  }
}

async function pedirJson(metodo, url, { headers = {}, data = undefined, signal } = {}) {
  const respuesta = await axios.request({
    url,
    method: metodo,
    headers,
    ...(data === undefined ? {} : { data }),
    timeout: API_TIMEOUT_MS,
    maxRedirects: 5,
    signal,
    responseType: 'text',
    validateStatus: (status) => status >= 200 && status < 400,
  })
  const texto = typeof respuesta.data === 'string' ? respuesta.data : JSON.stringify(respuesta.data)
  try { return JSON.parse(texto) } catch (_) {
    throw new Error(`Respuesta no JSON de ${new URL(url).host}`)
  }
}

/**
 * Resuelve el enlace real vía API (details → settings → PoW → challenge →
 * attest → playback). Devuelve `{ url, type, referer }` o null si la API
 * no entrega playback; el llamador cae al HTML.
 */
async function resolverViaApi(id, origin, signal) {
  const embedUrl = `${origin}/e/${id}`
  // 1) Detalles del iframe dinámico.
  const detalles = await pedirJson('GET', `${origin}/api/videos/${id}/embed/details`, {
    headers: cabecerasApi(origin, embedUrl, { 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' }),
    signal,
  })
  const iframeUrl = detalles?.embed_frame_url || detalles?.embed_url
  if (!iframeUrl) return null
  const iframeOrigin = new URL(iframeUrl).origin

  // 2) Settings: registra la sesión en el mirror del reproductor.
  const cabecerasIframe = cabecerasApi(iframeOrigin, iframeUrl, {
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty',
    'x-embed-parent': embedUrl,
  })
  try {
    await pedirJson('GET', `${iframeOrigin}/api/videos/${id}/embed/settings`, { headers: cabecerasIframe, signal })
  } catch (_) {
    // No es fatal: algunos mirrors no exigen este paso.
  }

  // Sesión temporal: 16 bytes hex aleatorios, igual que el navegador.
  const viewerId = randomBytes(16).toString('hex')
  const deviceId = randomBytes(16).toString('hex')
  const comunes = {
    ...cabecerasIframe,
    Cookie: `byse_viewer_id=${viewerId}; byse_device_id=${deviceId}`,
    Referer: iframeUrl,
  }

  // 3) Captcha PoW.
  const captcha = await pedirJson('POST', `${iframeOrigin}/api/videos/${id}/embed/captcha`, {
    headers: comunes, data: {}, signal,
  })
  if (!captcha?.pow_nonce || !captcha?.pow_token) return null
  const solucion = await resolverPow(captcha.pow_nonce, captcha.pow_difficulty ?? 16, signal)
  if (solucion == null) throw new Error('No pude resolver el reto PoW de Filemoon a tiempo.')

  // 4) Verificar el PoW.
  const verificacion = await pedirJson('POST', `${iframeOrigin}/api/videos/${id}/embed/captcha/verify`, {
    headers: comunes, data: { pow_token: captcha.pow_token, solution: solucion }, signal,
  })
  const captchaToken = verificacion?.token
  if (!captchaToken) return null

  // 5) Reto ECDSA.
  const reto = await pedirJson('POST', `${iframeOrigin}/api/videos/access/challenge`, {
    headers: comunes, data: {}, signal,
  })
  if (!reto?.nonce || !reto?.challenge_id) return null

  // 6) Attest: se firma el nonce con una clave P-256 efímera y se manda la
  //    clave pública en JWK, igual que hace el reproductor en el navegador.
  const par = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const firma = aB64url(firmar('sha256', Buffer.from(String(reto.nonce), 'utf8'), { key: par.privateKey, dsaEncoding: 'ieee-p1363' }))
  const jwk = par.publicKey.export({ format: 'jwk' })
  const attest = await pedirJson('POST', `${iframeOrigin}/api/videos/access/attest`, {
    headers: comunes,
    data: {
      viewer_id: viewerId,
      device_id: deviceId,
      challenge_id: reto.challenge_id,
      nonce: reto.nonce,
      signature: firma,
      public_key: { crv: 'P-256', ext: true, key_ops: ['verify'], kty: 'EC', x: jwk.x, y: jwk.y },
      client: {
        user_agent: UA,
        architecture: 'x86',
        bitness: '64',
        platform: 'Windows',
        platform_version: '15.0.0',
        pixel_ratio: 1,
        screen_width: 1920,
        screen_height: 1080,
        hardware_concurrency: 8,
        device_memory: 8,
        canvas_hash: aB64url(randomBytes(32)),
        audio_hash: aB64url(randomBytes(32)),
      },
      storage: {},
      attributes: { entropy: 'high' },
    },
    signal,
  })
  if (!attest?.token) return null

  // 7) Playback final (cifrado AES-256-GCM).
  const playbackRes = await pedirJson('POST', `${iframeOrigin}/api/videos/${id}/embed/playback`, {
    headers: { ...comunes, 'x-embed-parent': embedUrl, 'X-Captcha-Token': captchaToken },
    data: { fingerprint: { token: attest.token, viewer_id: viewerId, device_id: deviceId, confidence: attest.confidence ?? 0.5 } },
    signal,
  })
  const fuentes = descifrarPlayback(playbackRes?.playback)
  if (!fuentes.length) return null
  const elegida = fuentes.find((f) => /\.m3u8(?:[?#]|$)/i.test(f.url)) || fuentes[0]
  return { url: elegida.url, type: /\.m3u8(?:[?#]|$)/i.test(elegida.url) ? 'hls' : 'mp4', referer: `${iframeOrigin}/` }
}

async function resolverFuente(parsed, signal) {
  const origin = new URL(parsed.url).origin
  const notas = []

  // 1) API (camino actual).
  try {
    const viaApi = await resolverViaApi(parsed.id, origin, signal)
    if (viaApi) return viaApi
    notas.push('API sin playback')
  } catch (error) {
    notas.push(`API: ${error?.message || error}`)
  }

  // 2) Fallback viejo: HTML del embed.
  for (const pagina of [`${origin}/e/${parsed.id}`, `${origin}/d/${parsed.id}`, `${origin}/${parsed.id}`]) {
    try {
      const respuesta = await axios.get(pagina, {
        headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*', Referer: `${origin}/` },
        timeout: API_TIMEOUT_MS,
        maxRedirects: 5,
        signal,
        responseType: 'text',
        validateStatus: (status) => status >= 200 && status < 400,
      })
      const medio = extractFilemoonMedia(String(respuesta.data || ''), respuesta.request?.res?.responseUrl || pagina)
      if (medio) return medio
      notas.push(`${pagina}: sin file m3u8/mp4`)
    } catch (error) {
      notas.push(`${pagina}: ${error?.message || error}`)
    }
  }

  throw new Error(`No pude extraer el video de Filemoon (ID ${parsed.id}). ${notas.slice(-3).join(' | ')}`)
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
 * lleva el diagnóstico real de stderr: no se maquilla (los segmentos
 * PNG-wrapped, por ejemplo, hacen fallar el remux y eso hay que decirlo).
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
  console.log(`[FILEMOON] ffmpeg iniciado · ${binario}`)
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
    throw new Error('Filemoon devolvió una página en lugar del vídeo.')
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

export async function downloadFilemoonFile(inputUrl, outputPath, { signal } = {}) {
  const parsed = parseFilemoonUrl(inputUrl)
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
    throw new Error('La descarga de Filemoon quedó vacía o incompleta.')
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
  if (!input) return m.reply(`Envía o responde a un enlace Filemoon.\nEjemplo: *${usedPrefix || '.'}${command || 'filemoon'} https://filemoon.sx/e/ID*`)

  let parsed
  try { parsed = parseFilemoonUrl(input) } catch (error) { return m.reply(`❌ ${error.message}`) }

  if (!global.filemoonActiveDownloads) global.filemoonActiveDownloads = new Set()
  const lockKey = `${m.chat}:${m.sender}`
  if (global.filemoonActiveDownloads.has(lockKey)) return m.reply('⏳ Ya tienes una descarga Filemoon activa en este chat.')
  global.filemoonActiveDownloads.add(lockKey)

  const tempDir = path.join(TEMP_ROOT, randomUUID())
  const outputPath = path.join(tempDir, `filemoon-${parsed.id}.mp4`)
  let statusKey = null
  const update = async (message) => {
    if (statusKey) {
      try { await conn.sendMessage(m.chat, { text: message, edit: statusKey }) } catch (_) {}
    }
  }
  try {
    await fs.promises.mkdir(tempDir, { recursive: true })
    console.log(`[FILEMOON] Resolviendo enlace · ID ${parsed.id}`)
    const sent = await conn.sendMessage(m.chat, { text: `🔎 Resolviendo Filemoon · ID ${parsed.id}…` }, { quoted: m })
    statusKey = sent?.key || null
    await update('⬇️ Descargando desde Filemoon…')
    const { fileSize } = await downloadFilemoonFile(parsed.url, outputPath)
    const sizeMB = (fileSize / 1024 / 1024).toFixed(1)
    const filename = `Filemoon-${parsed.id}.mp4`
    await conn.sendMessage(m.chat, {
      document: { url: outputPath },
      fileName: filename,
      mimetype: 'video/mp4',
      caption: `✅ Descarga Filemoon completada\n📦 Tamaño: ${sizeMB} MB`,
    }, { quoted: m })
    console.log(`[FILEMOON] Enviado a WhatsApp · ${filename} · ${sizeMB} MB`)
    await update(`✅ Enviado: ${filename}`)
  } catch (error) {
    console.error(`[FILEMOON] Error · ID ${parsed.id} · ${error?.message || error}`)
    const message = `❌ ${String(error?.message || 'Falló la descarga Filemoon.').slice(0, 500)}`
    if (statusKey) await update(message)
    else await m.reply(message)
  } finally {
    global.filemoonActiveDownloads.delete(lockKey)
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

handler.help = ['filemoon <enlace>']
handler.tags = ['downloader']
handler.command = /^(filemoon|fmoon)$/i

export default handler
