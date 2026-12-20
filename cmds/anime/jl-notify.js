// cmds/anime/jl-notify.js — Notificador automático de nuevos episodios (Anime-JL)
// Molde: jk-notify.js (comandos, cola, vistos, portada MAL primero, captions
// limpias con `>`, orden viejo→nuevo, intervalo x3 de madrugada, aviso al
// owner tras 5 revisiones fallidas).
//
// Anime-JL (verificado 2026-12-19): responde 200 sin bloqueo Cloudflare y el
// HTML viene renderizado del servidor, así que aquí no hace falta wreq-js ni
// APIs de scraping: fetch nativo alcanza.
// - Portada: sección «Episodios Recientes Agregados» con tarjetas
//   /anime/<id>/<slug>/episodio-N (título, «Episodio N» y portada del episodio).
//   Latino/Castellano/sub son entradas separadas y se notifican por separado.
// - Episodio: la tabla de descarga Mega/MediaFire está tras modal VIP (sin
//   enlaces en el HTML); el streaming es libre y los embeds vienen en
//   `video[N] = '<iframe src="...">'`. Se descarga desde los embeds:
//   mp4upload primero (verificado con yt-dlp/helper), luego voe y el resto
//   con yt-dlp en orden de prioridad.

import * as cheerio from 'cheerio'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { DATA_DIR, TEMP_VIDEOS_DIR } from '../../src/funcion/paths.js'
import jpegThumbnailLibrary from '../../src/libraries/jpeg-thumbnail.cjs'
import { downloadMp4UploadFile } from '../downloads/mp4upload-dl.js'
import { downloadVoeWithMirrorFailover, parseVoeUrl } from '../downloads/voe-dl.js'

const JL_URL = 'https://www.anime-jl.net'
const ANILIST_URL = 'https://graphql.anilist.co'
const SOURCE_LABEL = 'Anime-JL 🇯🇵'
const OWNER_JID = '51925092348@s.whatsapp.net'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36'

const HTTP_TIMEOUT_MS = 18_000
const DL_TIMEOUT_MS = 3 * 60 * 60 * 1000
const CHECK_INTERVAL_DEFAULT = 10 // minutos
const QUEUE_DELAY_MS = 90_000
const MAX_SEEN_PER_CHAT = 500
const MAX_REQUEUES = 2
const MIN_VALID_BYTES = 256 * 1024
const MAX_VIDEO_BYTES = 2 * 1024 ** 3 // 2 GB límite de documentos WhatsApp
const COVER_CACHE_MAX = 300
const COVER_NEGATIVE_TTL_MS = 6 * 60 * 60 * 1000
const TRANSIENT_SEND_ERROR_RE = /connection closed|stream errored|timed out|econnreset|socket hang up|precondition required|etimedout|epipe/i
const IS_TEST_RUN = process.env.JL_NOTIFY_TEST === '1'

// Orden de intento de servidores de embed (mp4upload verificado primero).
const SERVER_PRIORITY = [
  'mp4upload',
  'voe',
  'uqload',
  'burstcloud',
  'savefiles',
  'hgcloud',
  'byse',
  'minochinos',
  'upns',
  '4meplayer',
  'p2pstream',
  'hqq',
  'embed',
]

const DB_DIR = DATA_DIR
if (!IS_TEST_RUN && !fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true })
const SEEN_FILE = path.join(DB_DIR, 'animejl_seen.json')
const STATE_FILE = path.join(DB_DIR, 'animejl_state.json')

// ─── Estado global persistente entre recargas ─────────────────────────────────

global.jlActiveChats = global.jlActiveChats || new Map()
global.jlEpisodeQueue = global.jlEpisodeQueue || []
global.jlQueueRunning = global.jlQueueRunning || false
global.jlConn = global.jlConn || null
global.jlQueuedIds = global.jlQueuedIds || new Set()
global.jlCheckingChats = global.jlCheckingChats || new Set()
global.jlCoverCache = global.jlCoverCache || new Map()
global.jlCoverNegTime = global.jlCoverNegTime || new Map()
global.jlCurrentJob = global.jlCurrentJob || null
global.jlLastCheckAt = global.jlLastCheckAt || 0
global.jlLastSent = global.jlLastSent || null
global.jlLastError = global.jlLastError || null
global.jlFailStreak = global.jlFailStreak || 0

// ─── Utilidades base ──────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const zeroPad = (n) => String(Number(n) || 0).padStart(2, '0')

function formatBytes(bytes) {
  const n = Number(bytes) || 0
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${n} B`
}

function formatClock(timestamp = Date.now()) {
  try {
    return new Intl.DateTimeFormat('es-PE', {
      timeZone: 'America/Lima', day: '2-digit', month: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(new Date(timestamp))
  } catch (_) {
    return new Date(timestamp).toISOString()
  }
}

function safeFile(value) {
  return String(value || 'video')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || 'video'
}

const ROMAN_SEASONS = { I: 1, II: 2, III: 3, IV: 4, V: 5, VI: 6, VII: 7, VIII: 8, IX: 9, X: 10 }

function getSeasonNumber(...values) {
  for (const value of values) {
    const text = String(value || '')
    const m = text.match(/(?:temporada|season)\s*[-_: ]*\s*(\d+|VIII|VII|VI|IX|IV|V|III|II|X|I)\b/i)
      || text.match(/\b(?:S|T)\s*(\d+)\b/i)
    if (m) {
      const n = /^\d+$/.test(m[1]) ? Number(m[1]) : ROMAN_SEASONS[m[1].toUpperCase()]
      if (n > 0) return n
    }
  }
  return 1
}

// Título limpio para buscar portada y nombrar archivo. Conserva la variante
// de audio (Latino/Castellano) porque en Anime-JL son entradas separadas.
function cleanTitle(titulo, epNum) {
  return String(titulo || '')
    .replace(new RegExp(`^\\s*(?:episodio|cap[ií]tulo|capitulo)\\s*0?${Number(epNum)}\\s*[-–—:]?\\s*`, 'i'), '')
    .replace(/\s*(?:(?:\d+|VIII|VII|VI|IX|IV|V|III|II|X|I)(?:st|nd|rd|th|ª|º)?\s*)?(?:temporada|season)\s*[-_: ]*\s*(?:\d+|VIII|VII|VI|IX|IV|V|III|II|X|I)?/ig, '')
    .replace(/\s*\b(?:S|T)\s*(?:\d+|VIII|VII|VI|IX|IV|V|III|II|X|I)\b/ig, '')
    .replace(/\s*\(\s*(?:720p|1080p|sin censura)\s*\)/ig, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function buildFileName(titulo, epNum, slug = '') {
  const season = getSeasonNumber(titulo, slug)
  const seasonLabel = season > 1 ? `T${season} ` : ''
  const title = cleanTitle(titulo || slug.replace(/[-_]+/g, ' '), epNum)
  return `${zeroPad(epNum)} ${seasonLabel}${safeFile(title)} [[JL]].mp4`
}

// Socket vivo + envío con reintentos (mismo criterio que jk-notify: el conn
// capturado al inicio de una descarga larga puede quedar muerto en el medio).
function socketSirve(sock) {
  if (!sock || typeof sock.sendMessage !== 'function') return false
  const ws = sock.ws
  if (ws) {
    if (typeof ws.isOpen === 'boolean') return ws.isOpen
    if (typeof ws.readyState === 'number') return ws.readyState === 1
  }
  return true
}

function socketVivo() {
  if (socketSirve(global.conn)) return global.conn
  if (socketSirve(global.jlConn)) return global.jlConn
  return null
}

const ES_ERROR_CONEXION = /connection closed|stream errored|timed out|econnreset|econnrefused|socket hang up|precondition required|connection lost|websocket.*closed|not connected/i
const REINTENTO_ESPERAS_MS = [0, 10_000, 30_000, 60_000]

async function enviarConReintento(chatId, contenido, opts) {
  let ultimoError = null
  for (let i = 0; i < REINTENTO_ESPERAS_MS.length; i++) {
    if (i > 0) await sleep(REINTENTO_ESPERAS_MS[i])
    const live = socketVivo()
    if (!live) {
      ultimoError = new Error('Connection Closed')
      continue
    }
    try {
      return await live.sendMessage(chatId, contenido, opts)
    } catch (e) {
      ultimoError = e instanceof Error ? e : new Error(String(e))
      if (!ES_ERROR_CONEXION.test(ultimoError.message)) throw ultimoError
    }
  }
  throw ultimoError || new Error('Connection Closed')
}

// ─── HTTP ─────────────────────────────────────────────────────────────────────

async function httpGet(url, { timeout = HTTP_TIMEOUT_MS, responseType = 'text', headers = {} } = {}) {
  const res = await fetch(url, {
    headers: {
      'user-agent': UA,
      'accept-language': 'es-419,es;q=0.9,en;q=0.8',
      ...headers,
    },
    signal: AbortSignal.timeout(timeout),
    redirect: 'follow',
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} en ${url}`)
  if (responseType === 'buffer') return Buffer.from(await res.arrayBuffer())
  if (responseType === 'json') return res.json()
  return res.text()
}

// ─── Parseo Anime-JL ──────────────────────────────────────────────────────────

const EPISODE_PATH_RE = /\/anime\/(\d+)\/([a-z0-9-]+)\/episodio-(\d+(?:\.\d+)?)\/?$/i

export function parseJlEpisodeUrl(candidate, baseUrl = `${JL_URL}/`) {
  try {
    const url = new URL(String(candidate || '').trim(), baseUrl)
    if (!/(^|\.)anime-jl\.net$/i.test(url.hostname)) return null
    const m = url.pathname.match(EPISODE_PATH_RE)
    if (!m) return null
    return {
      animeId: m[1],
      slug: m[2],
      epNum: Number(m[3]),
      epUrl: `${JL_URL}/anime/${m[1]}/${m[2]}/episodio-${m[3]}`,
      id: `jl:${m[1]}:${m[3]}`,
    }
  } catch (_) {
    return null
  }
}

// Portada → episodios recientes. Solo la sección «Episodios Recientes
// Agregados» (la de hentai usa otra lista y queda fuera); si el encabezado
// cambiara, se cae a todas las tarjetas de episodio de la portada.
export function parseLatestEpisodesHtml(html, baseUrl = JL_URL) {
  const $ = cheerio.load(html)
  let anchors = []
  $('h2').each((_, el) => {
    if (/episodios recientes agregados/i.test($(el).text())) {
      const ul = $(el).closest('.Title').nextAll('ul.ListEpisodios').first()
      anchors = ul.find('a[href*="/episodio-"]').toArray()
    }
  })
  if (!anchors.length) anchors = $('ul.ListEpisodios a[href*="/episodio-"]').toArray()

  const seen = new Set()
  const episodios = []
  for (const a of anchors) {
    const parsed = parseJlEpisodeUrl($(a).attr('href'), `${baseUrl}/`)
    if (!parsed || seen.has(parsed.id)) continue
    seen.add(parsed.id)
    const titulo = $(a).find('strong.Title').text().trim()
      || $(a).find('img').attr('alt')?.replace(/^ver\s+/i, '').replace(/\s+episodio\s+\d+$/i, '').trim()
      || parsed.slug.replace(/[-_]+/g, ' ')
    const img = $(a).find('img').attr('src') || ''
    episodios.push({
      ...parsed,
      titulo,
      imgUrl: img ? new URL(img, `${baseUrl}/`).href : '',
    })
  }
  return episodios
}

async function fetchLatestEpisodesJL() {
  const html = await httpGet(`${JL_URL}/`)
  const lista = parseLatestEpisodesHtml(html)
  if (!lista.length) throw new Error('La portada de Anime-JL no trajo episodios recientes')
  return lista
}

// Embeds de streaming del episodio: video[N] = '<iframe src="...">'
export function extractEmbedUrls(html) {
  const urls = []
  const re = /video\[\d+\]\s*=\s*['"]<iframe[^>]+src=["']([^"']+)["']/gi
  let m
  while ((m = re.exec(html)) !== null) {
    const url = m[1].trim()
    if (url && !urls.includes(url)) urls.push(url)
  }
  return urls
}

export function detectarServNombre(url) {
  const u = String(url || '').toLowerCase()
  for (const nombre of SERVER_PRIORITY) {
    if (nombre !== 'embed' && u.includes(nombre)) return nombre
  }
  if (u.includes('voe.')) return 'voe'
  return 'embed'
}

export function ordenarServidores(srvs) {
  const rank = (nombre) => {
    const i = SERVER_PRIORITY.indexOf(nombre)
    return i === -1 ? SERVER_PRIORITY.length : i
  }
  return [...srvs].sort((a, b) => rank(a.nombre) - rank(b.nombre))
}

async function scrapeServidoresJL(epUrl) {
  const html = await httpGet(epUrl, { headers: { referer: `${JL_URL}/` } })
  return ordenarServidores(
    extractEmbedUrls(html).map((url) => ({ nombre: detectarServNombre(url), url, kind: 'embed' })),
  )
}

// ─── Descarga ─────────────────────────────────────────────────────────────────

async function validateVideoFile(filePath) {
  const stat = await fsp.stat(filePath)
  if (stat.size < MIN_VALID_BYTES) {
    throw new Error(`Archivo descargado demasiado pequeño (${formatBytes(stat.size)})`)
  }
  if (stat.size > MAX_VIDEO_BYTES) {
    throw new Error(`Archivo (${formatBytes(stat.size)}) supera el límite de 2 GB`)
  }
  const fh = await fsp.open(filePath, 'r')
  try {
    const head = Buffer.alloc(Math.min(512, stat.size))
    await fh.read(head, 0, head.length, 0)
    const sample = head.toString('utf8').trimStart().toLowerCase()
    if (/^(?:<!doctype\s+html|<html\b|<head\b|<\\?xml\b|\{"(?:error|status|message)")/i.test(sample)) {
      throw new Error('El servidor devolvió una página HTML/error en lugar de video')
    }
  } finally {
    await fh.close()
  }
  return stat
}

function spawnWithTimeout(bin, args, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let errBuf = ''
    proc.stderr.on('data', (chunk) => {
      errBuf += chunk.toString()
      if (errBuf.length > 8192) errBuf = errBuf.slice(-8192)
    })
    const timer = setTimeout(() => {
      proc.kill('SIGKILL')
      reject(new Error(`${label} timeout`))
    }, timeoutMs)
    proc.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(errBuf.trim().slice(-500) || `${label} código ${code}`))
    })
    proc.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
}

async function descargarMp4Upload(url, outputDir, fileName) {
  const destPath = path.join(outputDir, fileName)
  await fsp.rm(destPath, { force: true }).catch(() => {})
  await downloadMp4UploadFile(url, destPath)
  await validateVideoFile(destPath)
  return destPath
}

async function descargarVoe(url, outputDir, fileName) {
  const normalized = String(url || '').trim().replace(/^http:\/\//i, 'https://')
  const voe = parseVoeUrl(normalized)
  const { outputPath: downloadedPath } = await downloadVoeWithMirrorFailover(voe, outputDir)
  const destPath = path.join(outputDir, fileName)
  if (downloadedPath !== destPath) {
    await fsp.rm(destPath, { force: true }).catch(() => {})
    await fsp.rename(downloadedPath, destPath)
  }
  await validateVideoFile(destPath)
  return destPath
}

// Resto de embeds con yt-dlp (uqload, burstcloud, savefiles, hgcloud, byse,
// minochinos, upns, 4meplayer, p2pstream, hqq…), como en jk-notify.
async function descargarEmbedYtDlp(embedUrl, outputDir, fileName, pageReferer) {
  const destPath = path.join(outputDir, fileName)
  const outTemplate = path.join(outputDir, 'video.%(ext)s')
  await spawnWithTimeout('yt-dlp', [
    '--no-check-certificate', '--no-warnings',
    '--concurrent-fragments', '8',
    '-f', 'best[ext=mp4]/bestvideo[ext=mp4]+bestaudio/best',
    '--merge-output-format', 'mp4',
    '--add-header', `User-Agent: ${UA}`,
    '--add-header', `Referer: ${pageReferer}`,
    '-o', outTemplate,
    embedUrl,
  ], DL_TIMEOUT_MS, 'yt-dlp')
  const archivos = (await fsp.readdir(outputDir)).filter((f) => /\.(mp4|mkv|webm)$/i.test(f))
  if (!archivos.length) throw new Error('yt-dlp no generó ningún archivo')
  const srcPath = path.join(outputDir, archivos[0])
  await validateVideoFile(srcPath)
  if (srcPath !== destPath) await fsp.rename(srcPath, destPath)
  return destPath
}

async function descargarServidor(srv, outputDir, fileName, epUrl) {
  if (srv.nombre === 'mp4upload') return descargarMp4Upload(srv.url, outputDir, fileName)
  if (srv.nombre === 'voe') return descargarVoe(srv.url, outputDir, fileName)
  return descargarEmbedYtDlp(srv.url, outputDir, fileName, epUrl)
}

// ─── Persistencia ─────────────────────────────────────────────────────────────

function loadJson(file, fallback = {}) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    return data && typeof data === 'object' ? data : fallback
  } catch (_) {
    return fallback
  }
}

function saveJsonAtomic(file, data) {
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
  fs.renameSync(tmp, file)
}

const loadSeen = () => loadJson(SEEN_FILE)
const saveSeen = (d) => saveJsonAtomic(SEEN_FILE, d)
const loadState = () => loadJson(STATE_FILE)
const saveState = (d) => saveJsonAtomic(STATE_FILE, d)

// ─── Portada: MAL oficial primero, AniList de respaldo (orden de CID) ────────

function getCachedCover(key) {
  if (!key || !global.jlCoverCache.has(key)) return undefined
  const value = global.jlCoverCache.get(key)
  if (value === null) {
    const negAt = global.jlCoverNegTime.get(key) || 0
    if (Date.now() - negAt >= COVER_NEGATIVE_TTL_MS) {
      global.jlCoverCache.delete(key)
      global.jlCoverNegTime.delete(key)
      return undefined
    }
  }
  return value
}

function setCachedCover(key, cover) {
  if (!key) return
  while (global.jlCoverCache.size >= COVER_CACHE_MAX) {
    const oldest = global.jlCoverCache.keys().next().value
    if (oldest === undefined) break
    global.jlCoverCache.delete(oldest)
    global.jlCoverNegTime.delete(oldest)
  }
  global.jlCoverCache.set(key, cover)
  if (cover === null) global.jlCoverNegTime.set(key, Date.now())
  else global.jlCoverNegTime.delete(key)
}

async function getCover(titulo, slug = '', epNum = 0) {
  // Sin la variante de audio para buscar: MAL/AniList no conocen «Latino».
  const sinVariante = (t) => t.replace(/\s*\b(?:latino|castellano)\b\s*$/i, '').trim()
  const candidates = [...new Set([
    sinVariante(cleanTitle(titulo, epNum)),
    sinVariante(String(titulo || '').trim()),
    String(slug || '').replace(/[-_]+/g, ' ').replace(/\s+\d+$/, '').trim(),
  ].filter(Boolean))]
  const key = candidates[0]?.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  if (!key) return null

  const cached = getCachedCover(key)
  if (cached !== undefined) return cached

  try {
    const clientId = fs.readFileSync(path.join(process.cwd(), 'tmp/cr-notify/mal-client-id.txt'), 'utf8').trim()
    if (clientId) {
      for (const search of candidates) {
        const data = await httpGet(
          `https://api.myanimelist.net/v2/anime?q=${encodeURIComponent(search)}&limit=5&fields=title,main_picture`,
          { headers: { accept: 'application/json', 'x-mal-client-id': clientId }, timeout: 10_000, responseType: 'json' },
        )
        const pic = data?.data?.[0]?.node?.main_picture
        const cover = pic?.large || pic?.medium
        if (cover) { setCachedCover(key, cover); return cover }
      }
    }
  } catch (_) {}

  const query = 'query ($search: String) { Page(perPage: 3) { media(search: $search, type: ANIME) { coverImage { extraLarge large medium } } } }'
  for (const search of candidates) {
    try {
      const res = await fetch(ANILIST_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': UA },
        body: JSON.stringify({ query, variables: { search } }),
        signal: AbortSignal.timeout(10_000),
      })
      if (!res.ok) continue
      const data = await res.json()
      const media = data?.data?.Page?.media || []
      const cover = media[0]?.coverImage?.extraLarge || media[0]?.coverImage?.large || media[0]?.coverImage?.medium
      if (cover) { setCachedCover(key, cover); return cover }
    } catch (_) {}
  }

  setCachedCover(key, null)
  return null
}

// ─── Envío de episodios y cola ────────────────────────────────────────────────

async function enviarEpisodio(chatId, ep) {
  const { titulo, epNum, epUrl, imgUrl, slug = '' } = ep
  const fileName = buildFileName(titulo, epNum, slug)
  await fsp.mkdir(TEMP_VIDEOS_DIR, { recursive: true })
  const tmpDir = path.join(TEMP_VIDEOS_DIR, `jl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`)
  await fsp.mkdir(tmpDir, { recursive: true })

  try {
    const srvs = await scrapeServidoresJL(epUrl)
    if (!srvs.length) throw new Error('No se encontraron servidores de video')

    let coverBuffer = null
    try {
      const coverUrl = await getCover(titulo, slug, epNum) || imgUrl
      if (coverUrl) {
        const buf = await httpGet(coverUrl, {
          responseType: 'buffer',
          headers: coverUrl.includes('anime-jl.net') ? { referer: `${JL_URL}/` } : {},
          timeout: 10_000,
        })
        if (Buffer.isBuffer(buf) && buf.length > 512) coverBuffer = buf
      }
    } catch (err) {
      console.warn(`[jl-notify] No se pudo obtener la portada de ${titulo}: ${err.message}`)
    }

    const caption = `> *${titulo}*\n> Episodio ${zeroPad(epNum)}`
    if (coverBuffer) await enviarConReintento(chatId, { image: coverBuffer, caption })
    else await enviarConReintento(chatId, { text: caption })

    let videoPath = null
    const errores = []
    for (const srv of srvs.slice(0, 6)) {
      try {
        videoPath = await descargarServidor(srv, tmpDir, fileName, epUrl)
        break
      } catch (err) {
        errores.push(`${srv.nombre}: ${err.message}`)
        console.warn(`[jl-notify] Servidor ${srv.nombre} falló para ${titulo} ep ${epNum}: ${err.message}`)
        for (const f of await fsp.readdir(tmpDir).catch(() => [])) {
          await fsp.rm(path.join(tmpDir, f), { recursive: true, force: true }).catch(() => {})
        }
      }
    }
    if (!videoPath) {
      throw new Error(`Todos los servidores fallaron (${errores.slice(0, 3).join(' | ') || 'sin detalle'})`)
    }

    const stat = await fsp.stat(videoPath)
    const sizeMB = (stat.size / 1024 / 1024).toFixed(1)
    let jpegThumbnail
    try { jpegThumbnail = await jpegThumbnailLibrary.createJpegThumbnail(videoPath) } catch (_) {}

    await enviarConReintento(chatId, {
      document: { url: videoPath },
      fileName,
      mimetype: 'video/mp4',
      jpegThumbnail,
      caption: `> *${titulo}*\n> Episodio ${zeroPad(epNum)} · ${sizeMB} MB`,
    })
    global.jlLastSent = { titulo, epNum, at: Date.now(), sizeMB }
    console.log(`[jl-notify] 🚀 Enviado como documento: ${fileName} (${sizeMB} MB)`)
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

function removeQueueItem(item) {
  const idx = global.jlEpisodeQueue.indexOf(item)
  if (idx !== -1) global.jlEpisodeQueue.splice(idx, 1)
  global.jlQueuedIds.delete(`${item.chatId}:${item.ep.id}`)
}

async function procesarCola() {
  if (global.jlQueueRunning || !global.jlEpisodeQueue.length) return
  global.jlQueueRunning = true
  try {
    while (global.jlEpisodeQueue.length) {
      const item = global.jlEpisodeQueue[0]
      const { chatId, ep } = item
      global.jlCurrentJob = { chatId, titulo: ep.titulo, epNum: ep.epNum, startedAt: Date.now() }

      let finished = false
      for (let intento = 1; intento <= 3 && !finished; intento += 1) {
        if (!socketVivo()) {
          await sleep(180_000)
          continue
        }
        try {
          await enviarEpisodio(chatId, ep)
          finished = true
          removeQueueItem(item)
          global.jlLastError = null

          const seen = loadSeen()
          if (!Array.isArray(seen[chatId])) seen[chatId] = []
          if (!seen[chatId].includes(ep.id)) seen[chatId].push(ep.id)
          if (seen[chatId].length > MAX_SEEN_PER_CHAT) seen[chatId] = seen[chatId].slice(-MAX_SEEN_PER_CHAT)
          saveSeen(seen)
        } catch (err) {
          global.jlLastError = { message: err.message, at: Date.now() }
          const transient = TRANSIENT_SEND_ERROR_RE.test(String(err?.message || ''))
          if (transient && intento < 3) {
            await sleep(intento * 120_000)
          } else if (transient && (item.requeues || 0) < MAX_REQUEUES) {
            item.requeues = (item.requeues || 0) + 1
            const idx = global.jlEpisodeQueue.indexOf(item)
            if (idx !== -1) global.jlEpisodeQueue.splice(idx, 1)
            global.jlEpisodeQueue.push(item)
            finished = true
            await sleep(180_000)
          } else {
            removeQueueItem(item)
            finished = true
            try {
              await enviarConReintento(chatId, {
                text: `❌ Error enviando *${ep.titulo}* ep *${zeroPad(ep.epNum)}*:\n${err.message}`,
              })
            } catch (_) {}
          }
        }
      }

      global.jlCurrentJob = null
      if (global.jlEpisodeQueue.length) await sleep(QUEUE_DELAY_MS)
    }
  } finally {
    global.jlCurrentJob = null
    global.jlQueueRunning = false
  }
}

async function checkNuevosEpisodios(chatId, { throwOnError = false } = {}) {
  if (global.jlCheckingChats.has(chatId)) return { skipped: true, queued: 0 }
  global.jlCheckingChats.add(chatId)
  try {
    let lista = []
    try {
      lista = await fetchLatestEpisodesJL()
      global.jlLastCheckAt = Date.now()
      global.jlLastError = null
      global.jlFailStreak = 0
      console.log(`[jl-notify] Revisión OK: ${lista.length} episodios en portada`)
    } catch (err) {
      global.jlLastCheckAt = Date.now()
      global.jlLastError = { message: err.message, at: Date.now() }
      global.jlFailStreak = (global.jlFailStreak || 0) + 1
      console.warn(`[jl-notify] Chequeo falló (${global.jlFailStreak} seguidos): ${err.message}`)
      if (global.jlFailStreak === 5 && global.jlConn) {
        try { await global.jlConn.sendMessage(OWNER_JID, { text: `⚠️ jl-notify lleva 5 revisiones fallando seguidas.\n> ${err.message}` }) } catch (_) {}
      }
      if (throwOnError) throw err
      return { skipped: false, queued: 0 }
    }

    if (!lista.length) return { skipped: false, queued: 0 }

    const seen = loadSeen()
    if (!Array.isArray(seen[chatId])) seen[chatId] = []
    const seenSet = new Set(seen[chatId])
    // Portada viene nuevo→viejo; se encola viejo→nuevo como en jk.
    const nuevos = lista.filter((e) => !seenSet.has(e.id) && !global.jlQueuedIds.has(`${chatId}:${e.id}`)).reverse()
    if (!nuevos.length) return { skipped: false, queued: 0 }

    if (nuevos.length > 1) {
      try {
        await enviarConReintento(chatId, {
          text: `📋 *${nuevos.length} episodios nuevos detectados*\n\n`
            + nuevos.map((e, i) => `${i + 1}. *${e.titulo}* — Ep ${zeroPad(e.epNum)} [${SOURCE_LABEL}]`).join('\n')
            + '\n\n⏳ _Se enviarán de uno en uno..._',
        })
      } catch (_) {}
    }

    for (const ep of nuevos) {
      global.jlEpisodeQueue.push({ chatId, ep, requeues: 0 })
      global.jlQueuedIds.add(`${chatId}:${ep.id}`)
    }
    procesarCola().catch(() => {})
    return { skipped: false, queued: nuevos.length }
  } finally {
    global.jlCheckingChats.delete(chatId)
  }
}

// ─── Programador y watchdog ───────────────────────────────────────────────────

function iniciarNotificador(chatId, conn, intervalMin = CHECK_INTERVAL_DEFAULT) {
  if (conn) global.jlConn = conn
  if (global.jlActiveChats.has(chatId)) clearTimeout(global.jlActiveChats.get(chatId).timer)
  const tick = () => {
    if (global.jlConn) checkNuevosEpisodios(chatId).catch(() => {})
    const hora = new Date().getHours()
    const factor = (hora >= 1 && hora < 7) ? 3 : 1
    const t = setTimeout(tick, intervalMin * factor * 60 * 1000)
    t.unref?.()
    const entry = global.jlActiveChats.get(chatId)
    if (entry) entry.timer = t
  }
  const timer = setTimeout(tick, intervalMin * 60 * 1000)
  timer.unref?.()
  global.jlActiveChats.set(chatId, { timer, intervalMin, startedAt: Date.now() })
  const state = loadState()
  state[chatId] = { intervalMin, startedAt: Date.now() }
  saveState(state)
}

function detenerNotificador(chatId) {
  const entry = global.jlActiveChats.get(chatId)
  if (entry) {
    clearTimeout(entry.timer)
    global.jlActiveChats.delete(chatId)
  }
  const state = loadState()
  delete state[chatId]
  saveState(state)
}

function restaurarNotificadores(conn) {
  if (!conn) return
  for (const [chatId, cfg] of Object.entries(loadState())) {
    if (!global.jlActiveChats.has(chatId)) {
      iniciarNotificador(chatId, conn, cfg?.intervalMin || CHECK_INTERVAL_DEFAULT)
    }
  }
}

if (!IS_TEST_RUN) {
  if (global.jlWatchdog) clearInterval(global.jlWatchdog)
  global.jlWatchdog = setInterval(() => restaurarNotificadores(global.jlConn), 2 * 60 * 1000)
  global.jlWatchdog.unref?.()
}

// ─── Handler de comandos ──────────────────────────────────────────────────────

const handler = async (m, { conn, text, usedPrefix, command }) => {
  if (conn) global.jlConn = conn

  if (command === 'jlstart') {
    const min = parseInt(text?.trim(), 10)
    const intervalMin = (!Number.isNaN(min) && min >= 5 && min <= 60) ? min : CHECK_INTERVAL_DEFAULT
    iniciarNotificador(m.chat, conn, intervalMin)
    await conn.sendMessage(m.chat, {
      text: `✅ *Notificador Anime-JL activado*\n\n╭━━━━━━〔 📡 〕━━━━━━\n┃ ⏱️ Intervalo: *${intervalMin} min*\n┃ 🇯🇵 ${SOURCE_LABEL}\n┃ 💬 Chat registrado\n╰━━━━━━━━━━━━━━━━━━\n\n_Usa ${usedPrefix}jlstop para detener._`,
    }, { quoted: m })

    try {
      const lista = await fetchLatestEpisodesJL()
      const seen = loadSeen()
      if (!Array.isArray(seen[m.chat])) seen[m.chat] = []
      const seenSet = new Set(seen[m.chat])
      for (const ep of lista) {
        if (!seenSet.has(ep.id)) {
          seen[m.chat].push(ep.id)
          seenSet.add(ep.id)
        }
      }
      seen[m.chat] = seen[m.chat].slice(-MAX_SEEN_PER_CHAT)
      saveSeen(seen)
      await conn.sendMessage(m.chat, {
        text: `📋 *${lista.length}* episodios de Anime-JL registrados como base.\n_Solo los nuevos se enviarán._`,
      }, { quoted: m })
    } catch (err) {
      await conn.sendMessage(m.chat, { text: `⚠️ Chequeo inicial falló: ${err.message}` }, { quoted: m })
    }
    return
  }

  if (command === 'jlstop') {
    if (!global.jlActiveChats.has(m.chat)) return m.reply('ℹ️ El notificador no estaba activo.')
    detenerNotificador(m.chat)
    return m.reply(`🛑 *Notificador detenido.*\n_Usa ${usedPrefix}jlstart para reactivar._`)
  }

  if (command === 'jlstatus') {
    const active = global.jlActiveChats.has(m.chat)
    const entry = global.jlActiveChats.get(m.chat)
    const cola = global.jlEpisodeQueue.filter((i) => i.chatId === m.chat)
    const vistos = (loadSeen()[m.chat] || []).length
    const job = global.jlCurrentJob
    const lines = [
      '📡 *Estado Anime-JL*',
      '',
      active ? `✅ *Activo* — cada ${entry.intervalMin} min` : '🔴 *Inactivo*',
      '🌐 Cliente HTTP: *fetch nativo (directo, sin proxy)*',
      `📋 Cola: *${cola.length}* pendiente(s)`,
      `🔵 Procesando: *${global.jlQueueRunning ? 'Sí' : 'No'}*${job ? ` (${job.titulo} ep ${zeroPad(job.epNum)})` : ''}`,
      `👁️ Vistos: *${vistos}*`,
      global.jlLastCheckAt ? `🕒 Último chequeo: *${formatClock(global.jlLastCheckAt)}*` : null,
      global.jlLastSent ? `🚀 Último envío: *${global.jlLastSent.titulo}* ep ${zeroPad(global.jlLastSent.epNum)} (${global.jlLastSent.sizeMB} MB)` : null,
      global.jlLastError ? `⚠️ Último error: _${global.jlLastError.message.slice(0, 180)}_` : null,
    ].filter((line) => line !== null)
    return m.reply(lines.join('\n'))
  }

  if (command === 'jlqueue') {
    if (!global.jlEpisodeQueue.length) return m.reply('✅ Cola vacía.')
    const lines = global.jlEpisodeQueue.map((item, idx) =>
      `${idx + 1}. *${item.ep.titulo}* ep ${zeroPad(item.ep.epNum)}${item.chatId === m.chat ? ' ← este chat' : ''}`,
    )
    return m.reply(`📋 *Cola (${global.jlEpisodeQueue.length}):*\n\n${lines.join('\n')}`)
  }

  if (command === 'jlflush') {
    const removed = global.jlEpisodeQueue.filter((i) => i.chatId === m.chat)
    global.jlEpisodeQueue = global.jlEpisodeQueue.filter((i) => i.chatId !== m.chat)
    for (const item of removed) {
      global.jlQueuedIds.delete(`${item.chatId}:${item.ep.id}`)
    }
    return m.reply(`🗑️ *${removed.length}* episodio(s) eliminado(s) de la cola.`)
  }

  if (command === 'jlunblock') {
    const estaba = global.jlQueueRunning
    global.jlQueueRunning = false
    global.jlCurrentJob = null
    procesarCola().catch(() => {})
    return m.reply(`🔓 Cola desbloqueada${estaba ? ' (estaba trabada)' : ''}.`)
  }

  if (command === 'jlservers') {
    const candidate = String(text || '').trim().match(/https?:\/\/[^\s<>"']+/i)?.[0] || String(text || '').trim()
    const episode = parseJlEpisodeUrl(candidate, `${JL_URL}/`)
    if (!episode) {
      return m.reply(`❌ Envía una URL de episodio de Anime-JL.\nEjemplo: *${usedPrefix}jlservers https://www.anime-jl.net/anime/2194/one-punch-man-season-3-latino-v2-8/episodio-12*`)
    }
    try {
      const servers = await scrapeServidoresJL(episode.epUrl)
      if (!servers.length) return m.reply('❌ No encontré servidores en ese episodio.')
      const lines = servers.map((server, index) =>
        `${index + 1}. *${server.nombre}* · ${server.kind}\n${server.url}`,
      )
      return m.reply(`🔗 *Servidores de ${episode.slug} · episodio ${episode.epNum}*\n\n${lines.join('\n\n')}`)
    } catch (err) {
      return m.reply(`❌ No pude leer los servidores de Anime-JL:\n${String(err?.message || err).slice(0, 500)}`)
    }
  }

  if (command === 'jlcheck') {
    await m.reply('🔍 Chequeando Anime-JL...')
    try {
      const result = await checkNuevosEpisodios(m.chat, { throwOnError: true })
      if (result.skipped) return m.reply('⏳ Ya hay un chequeo en curso para este chat.')
      if (!result.queued) return m.reply('✅ Sin episodios nuevos.')
    } catch (err) {
      return m.reply(`❌ Error al chequear Anime-JL:\n${err.message}`)
    }
    return
  }

  if (command === 'jlinterval') {
    const min = parseInt(text?.trim(), 10)
    if (Number.isNaN(min) || min < 5 || min > 60) {
      return m.reply(`❌ Número entre *5* y *60*.\nEj: ${usedPrefix}jlinterval 15`)
    }
    if (!global.jlActiveChats.has(m.chat)) return m.reply(`⚠️ Usa *${usedPrefix}jlstart* primero.`)
    iniciarNotificador(m.chat, conn, min)
    return m.reply(`⏱️ Intervalo actualizado a *${min} minutos*.`)
  }

  if (command === 'jlexample') {
    const cantidad = Math.min(Math.max(parseInt(text?.trim(), 10) || 1, 1), 10)
    await m.reply(`🔍 Obteniendo los *${cantidad}* episodio(s) más reciente(s) de *Anime-JL*...`)
    let lista
    try {
      lista = await fetchLatestEpisodesJL()
    } catch (err) {
      return m.reply(`❌ Error: ${err.message}`)
    }
    if (!lista.length) return m.reply('❌ Sin episodios disponibles.')
    const seleccion = lista.slice(0, cantidad)
    if (seleccion.length > 1) {
      await m.reply(
        `📋 *${seleccion.length} episodios seleccionados (${SOURCE_LABEL}):*\n\n`
        + seleccion.map((e, i) => `${i + 1}. *${e.titulo}* — Ep ${zeroPad(e.epNum)}`).join('\n')
        + '\n\n⏳ _Se enviarán de uno en uno..._',
      )
    }
    for (const ep of seleccion) {
      const key = `${m.chat}:${ep.id}`
      if (!global.jlQueuedIds.has(key)) {
        global.jlEpisodeQueue.push({ chatId: m.chat, ep, requeues: 0 })
        global.jlQueuedIds.add(key)
      }
    }
    procesarCola().catch(() => {})
  }
}

handler.command = /^(jlstart|jlstop|jlstatus|jlcheck|jlqueue|jlflush|jlunblock|jlservers|jlinterval|jlexample)$/i
handler.tags = ['anime', 'notificaciones']
handler.help = [
  'jlstart [min]',
  'jlstop',
  'jlstatus',
  'jlcheck',
  'jlqueue',
  'jlflush',
  'jlunblock',
  'jlservers <URL>',
  'jlinterval <min>',
  'jlexample [N]',
]
handler.before = async (_m, { conn }) => {
  if (conn) global.jlConn = conn
  restaurarNotificadores(conn)
}

export default handler
