// cmds/anime/re-notify.js — Notificador de nuevos episodios (Re:ANIME)
// Molde: jl-notify.js (comandos re-*, cola, vistos, portada MAL primero,
// captions limpias con `>`, orden viejo→nuevo, intervalo x3 de madrugada,
// aviso al owner tras 5 revisiones fallidas).
//
// Re:ANIME (verificado 2026-12-20): https://reanime.cz/home responde 200,
// HTML renderizado del servidor (SvelteKit), fetch nativo alcanza.
// - Portada: sección «Latest Episodes» con tarjetas /watch/<slug>?ep=latest,
//   badge «sub/dub/total» (primer número = episodio sub más reciente).
// - Servidores: API pública /api/flix/<anilistId>/<ep>?mal=<malId> devuelve
//   HD-1/HD-2 (flixcloud.cc) en variantes sub y dub del MISMO embed.
// - Audio: sub = japonés, dub = inglés (dual JP/EN). NO hay audio
//   latino/español. Subtítulos .ass en muchos idiomas, incluido español
//   latino y europeo, según el episodio.
// - Descarga SÍ viable (botón de descarga, verificado 2026-12-20): el embed
//   va cifrado, pero flixcloud.cc/d/<accessId> es público sin cuenta/VIP:
//   su __data.json trae base+token+fileId, /download/<fileId>/progress
//   (SSE) prepara el archivo y /download/<fileId>?token= entrega el MKV
//   1080p dual JP/EN (Blue Box S2 ep 11: 767 MB, range 206 OK).
//   Se manda como documento; si la descarga falla, tarjeta con enlace.

import * as cheerio from 'cheerio'
import fs from 'node:fs'
import path from 'node:path'
import fsp from 'node:fs/promises'
import { DATA_DIR, TEMP_VIDEOS_DIR } from '../../src/funcion/paths.js'
import jpegThumbnailLibrary from '../../src/libraries/jpeg-thumbnail.cjs'
import { execFile } from 'node:child_process'

const RE_URL = 'https://reanime.cz'
const ANILIST_URL = 'https://graphql.anilist.co'
const SOURCE_LABEL = 'Re:ANIME 🇯🇵'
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
const IS_TEST_RUN = process.env.RE_NOTIFY_TEST === '1'

const SERVER_PRIORITY = ['HD-2', 'HD-1']

const DB_DIR = DATA_DIR
if (!IS_TEST_RUN && !fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true })
const SEEN_FILE = path.join(DB_DIR, 'reanime_seen.json')
const STATE_FILE = path.join(DB_DIR, 'reanime_state.json')

// ─── Estado global persistente entre recargas ─────────────────────────────────

global.reActiveChats = global.reActiveChats || new Map()
global.reEpisodeQueue = global.reEpisodeQueue || []
global.reQueueRunning = global.reQueueRunning || false
global.reConn = global.reConn || null
global.reQueuedIds = global.reQueuedIds || new Set()
global.reCheckingChats = global.reCheckingChats || new Set()
global.reCoverCache = global.reCoverCache || new Map()
global.reCoverNegTime = global.reCoverNegTime || new Map()
global.reCurrentJob = global.reCurrentJob || null
global.reLastCheckAt = global.reLastCheckAt || 0
global.reLastSent = global.reLastSent || null
global.reLastError = global.reLastError || null
global.reFailStreak = global.reFailStreak || 0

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
// de audio (Latino/Castellano) porque en Re:ANIME son entradas separadas.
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
  return `${zeroPad(epNum)} ${seasonLabel}${safeFile(title)} [[𝗖𝗜𝗗]].mkv`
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
  if (socketSirve(global.reConn)) return global.reConn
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

// ─── Parseo Re:ANIME ──────────────────────────────────────────────────────────

const WATCH_PATH_RE = /^\/watch\/([a-z0-9-]+)\/?$/i

export function parseReEpisodeUrl(candidate, baseUrl = `${RE_URL}/`) {
  try {
    const url = new URL(String(candidate || '').trim(), baseUrl)
    if (!/(^|\.)reanime\.cz$/i.test(url.hostname)) return null
    const m = url.pathname.match(WATCH_PATH_RE)
    if (!m) return null
    const epRaw = url.searchParams.get('ep')
    const epNum = epRaw && epRaw !== 'latest' ? Number(epRaw) : null
    return {
      slug: m[1],
      epNum,
      epUrl: `${RE_URL}/watch/${m[1]}${epNum ? `?ep=${epNum}` : '?ep=latest'}`,
      id: epNum ? `re:${m[1]}:${epNum}` : null,
    }
  } catch (_) {
    return null
  }
}

// Portada → «Latest Episodes»: tarjetas /watch/<slug>?ep=latest con badge
// «sub/dub/total»; el primer número es el episodio sub más reciente y el
// segundo cuántos episodios tienen dub (audio inglés).
export function parseLatestEpisodesHtml(html, baseUrl = RE_URL) {
  const $ = cheerio.load(html)
  let anchors = []
  $('h2').each((_, el) => {
    if (/latest episodes/i.test($(el).text())) {
      const section = $(el).closest('section, div').parent()
      anchors = section.find('a[href*="/watch/"]').toArray()
    }
  })
  if (!anchors.length) anchors = $('a[href*="/watch/"][href*="ep=latest"]').toArray()

  const seen = new Set()
  const episodios = []
  for (const a of anchors) {
    const parsed = parseReEpisodeUrl($(a).attr('href'), `${baseUrl}/`)
    if (!parsed) continue
    // Badge: score con decimal + enteros [sub, dub]; solo enteros.
    const enteros = $(a).find('span.tabular-nums').toArray()
      .map((el) => $(el).text().trim())
      .filter((t) => /^\d+$/.test(t))
      .map(Number)
    const epNum = enteros[0]
    if (!epNum) continue
    const id = `re:${parsed.slug}:${epNum}`
    if (seen.has(id)) continue
    seen.add(id)
    const titulo = $(a).find('[data-anime-title]').first().text().trim()
      || $(a).find('img').attr('alt')?.trim()
      || parsed.slug.replace(/[-_]+/g, ' ')
    const img = $(a).find('img').attr('src') || ''
    episodios.push({
      slug: parsed.slug,
      epNum,
      dubbed: enteros[1] || 0,
      epUrl: `${RE_URL}/watch/${parsed.slug}?ep=${epNum}`,
      id,
      titulo,
      imgUrl: img ? new URL(img, `${baseUrl}/`).href : '',
    })
  }
  return episodios
}

async function fetchLatestEpisodesRE() {
  const html = await httpGet(`${RE_URL}/home`)
  const lista = parseLatestEpisodesHtml(html)
  if (!lista.length) throw new Error('La portada de Re:ANIME no trajo episodios recientes')
  return lista
}

// IDs AniList/MAL y episodio actual desde el JSON embebido de la página watch.
export function parseWatchIds(html) {
  const anilist = Number(String(html).match(/anilist_id:(\d+)/)?.[1]) || null
  const mal = Number(String(html).match(/mal_id:(\d+)/)?.[1]) || null
  const currentEpisode = Number(String(html).match(/currentEpisode:(\d+)/)?.[1]) || null
  return { anilist, mal, currentEpisode }
}

// Servidores HD-1/HD-2 (flixcloud) vía API pública; sub=japonés, dub=inglés.
export function ordenarServidores(srvs) {
  const rank = (nombre) => {
    const i = SERVER_PRIORITY.indexOf(nombre)
    return i === -1 ? SERVER_PRIORITY.length : i
  }
  return [...srvs].sort((a, b) => rank(a.nombre) - rank(b.nombre))
}

async function scrapeServidoresRE(ep) {
  const html = await httpGet(ep.epUrl, { headers: { referer: `${RE_URL}/home` } })
  const { anilist, mal, currentEpisode } = parseWatchIds(html)
  const epNum = ep.epNum || currentEpisode
  if (!anilist && !mal) throw new Error('Sin ID AniList/MAL en la página del episodio')
  const params = new URLSearchParams()
  if (mal) params.set('mal', String(mal))
  const data = await httpGet(
    `${RE_URL}/api/flix/${anilist || 0}/${epNum}${params.toString() ? `?${params}` : ''}`,
    { headers: { accept: 'application/json', referer: ep.epUrl }, responseType: 'json' },
  )
  const servers = Array.isArray(data?.servers) ? data.servers : []
  return ordenarServidores(servers.map((s) => ({
    nombre: s.serverName || 'HD',
    url: s.dataLink,
    kind: s.dataType || 'sub', // sub = audio japonés, dub = audio inglés
  })).filter((s) => s.url))
}

// Idiomas de subtítulos .ass del embed (incluye español latino/europeo si hay).
export function parseSubtitleLanguages(html) {
  return [...new Set([...String(html).matchAll(/language:"([^"]+)"/g)].map((m) => m[1]))]
}

async function fetchSubtitleLanguages(embedUrl, referer) {
  try {
    const html = await httpGet(embedUrl, { headers: { referer }, timeout: 12_000 })
    return parseSubtitleLanguages(html)
  } catch (_) {
    return []
  }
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
  if (!key || !global.reCoverCache.has(key)) return undefined
  const value = global.reCoverCache.get(key)
  if (value === null) {
    const negAt = global.reCoverNegTime.get(key) || 0
    if (Date.now() - negAt >= COVER_NEGATIVE_TTL_MS) {
      global.reCoverCache.delete(key)
      global.reCoverNegTime.delete(key)
      return undefined
    }
  }
  return value
}

function setCachedCover(key, cover) {
  if (!key) return
  while (global.reCoverCache.size >= COVER_CACHE_MAX) {
    const oldest = global.reCoverCache.keys().next().value
    if (oldest === undefined) break
    global.reCoverCache.delete(oldest)
    global.reCoverNegTime.delete(oldest)
  }
  global.reCoverCache.set(key, cover)
  if (cover === null) global.reCoverNegTime.set(key, Date.now())
  else global.reCoverNegTime.delete(key)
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


// ─── Descarga flixcloud (botón público, sin cuenta/VIP) ──────────────────────

export function parseFlixDownloadData(json) {
  const nodes = Array.isArray(json?.nodes) ? json.nodes : []
  for (const node of nodes) {
    const arr = node?.data
    if (!Array.isArray(arr)) continue
    const resolve = (v) => (typeof v === 'number' ? arr[v] : v)
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue
      if ('download' in item && 'video' in item) {
        const video = resolve(item.video) || {}
        const download = resolve(item.download) || {}
        const out = {
          fileId: resolve(video.fileId),
          filename: resolve(video.filename),
          sizeBytes: resolve(video.sizeBytes),
          disabled: resolve(download.disabled),
          base: resolve(download.base),
          token: resolve(download.token),
        }
        if (out.fileId && out.base && out.token) return out
      }
    }
  }
  return null
}

async function descargarFlix(embedUrl, destPath) {
  const u = new URL(embedUrl)
  const accessId = u.pathname.split('/').filter(Boolean).pop()
  if (!accessId) throw new Error('Embed sin accessId')
  const data = await httpGet(
    `${u.origin}/d/${accessId}/__data.json?x-sveltekit-invalidated=01`,
    { headers: { accept: 'application/json', referer: `${RE_URL}/` }, responseType: 'json', timeout: 30_000 },
  )
  const dl = parseFlixDownloadData(data)
  if (!dl) throw new Error('flixcloud no trajo datos de descarga')
  if (dl.disabled) throw new Error('Descargas deshabilitadas en flixcloud')
  if (dl.sizeBytes > MAX_VIDEO_BYTES) throw new Error(`Archivo supera 2 GB (${dl.sizeBytes} bytes)`)
  // Preparación SSE hasta ready (token ligado a la IP: todo desde el host)
  const prog = await fetch(`${dl.base}/download/${dl.fileId}/progress?token=${encodeURIComponent(dl.token)}`, {
    headers: { 'user-agent': UA, referer: `${u.origin}/` },
    signal: AbortSignal.timeout(10 * 60_000),
  })
  if (!prog.ok) throw new Error(`Progress HTTP ${prog.status}`)
  const progText = await prog.text()
  if (!/"status"\s*:\s*"ready"/.test(progText)) throw new Error(`Descarga no lista: ${progText.slice(0, 120)}`)
  const res = await fetch(`${dl.base}/download/${dl.fileId}?token=${encodeURIComponent(dl.token)}`, {
    headers: { 'user-agent': UA, referer: `${u.origin}/` },
    signal: AbortSignal.timeout(DL_TIMEOUT_MS),
  })
  if (!res.ok || !res.body) throw new Error(`Download HTTP ${res.status}`)
  const { pipeline } = await import('node:stream/promises')
  const { Readable } = await import('node:stream')
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(destPath))
  const stat = await fsp.stat(destPath)
  if (stat.size < MIN_VALID_BYTES) throw new Error(`Archivo demasiado pequeño (${stat.size} bytes)`)
  return { sizeBytes: stat.size, filename: dl.filename }
}

// ─── Remux: solo audios jpn/spa y subs spa (orden de CID) ────────────────────
// mkvmerge -J identifica pistas; sin mkvmerge, ffprobe+ffmpeg -map.
// Si el remux falla, se envía el original.

const KEEP_AUDIO_LANGS = new Set(['jpn', 'spa', 'es', 'ja'])
const KEEP_SUB_LANGS = new Set(['spa', 'es'])

export function selectTracks(tracks) {
  const norm = (l) => String(l || '').trim().toLowerCase()
  const audio = tracks.filter(t => t.type === 'audio' && KEEP_AUDIO_LANGS.has(norm(t.language)))
  const subs = tracks.filter(t => t.type === 'subtitles' && KEEP_SUB_LANGS.has(norm(t.language)))
  return {
    audioIds: (audio.length ? audio : tracks.filter(t => t.type === 'audio').slice(0, 1)).map(t => t.id),
    subIds: subs.map(t => t.id),
  }
}

function run(cmd, args, timeout = 30 * 60_000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) { err.stdout = stdout; err.stderr = stderr; reject(err) } else resolve(stdout)
    })
  })
}

export async function remuxSeleccionado(inputPath, outputPath) {
  // mkvmerge primero
  try {
    const info = JSON.parse(await run('mkvmerge', ['-J', inputPath], 60_000))
    const tracks = (info.tracks || []).map(t => ({
      id: t.id, type: t.type, language: t.properties?.language || t.properties?.language_ietf || '',
    }))
    const { audioIds, subIds } = selectTracks(tracks)
    const args = ['-o', outputPath]
    if (audioIds.length) args.push('--audio-tracks', audioIds.join(','))
    args.push(subIds.length ? '--subtitle-tracks' : '--no-subtitles', ...(subIds.length ? [subIds.join(',')] : []), inputPath)
    await run('mkvmerge', args)
    return 'mkvmerge'
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }
  // Respaldo ffmpeg
  const probe = JSON.parse(await run('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_streams', inputPath], 60_000))
  const streams = probe.streams || []
  const tracks = streams.map(s => ({
    id: s.index,
    type: s.codec_type === 'subtitle' ? 'subtitles' : s.codec_type,
    language: s.tags?.language || '',
  }))
  const { audioIds, subIds } = selectTracks(tracks)
  const video = streams.find(s => s.codec_type === 'video')
  const args = ['-y', '-i', inputPath]
  if (video) args.push('-map', `0:${video.index}`)
  for (const id of [...audioIds, ...subIds]) args.push('-map', `0:${id}`)
  args.push('-c', 'copy', outputPath)
  await run('ffmpeg', args)
  return 'ffmpeg'
}

// ─── Envío de episodios y cola ────────────────────────────────────────────────
// Tarjeta con portada MAL + documento MKV descargado de flixcloud;
// si la descarga falla, queda solo la tarjeta con enlace.

async function enviarEpisodio(chatId, ep) {
  const { titulo, epNum, epUrl, imgUrl, slug = '' } = ep

  const srvs = await scrapeServidoresRE(ep).catch((err) => {
    console.warn(`[re-notify] Servidores no disponibles para ${titulo} ep ${epNum}: ${err.message}`)
    return []
  })
  const haySub = srvs.some((s) => s.kind === 'sub')
  const hayDub = srvs.some((s) => s.kind === 'dub')
  const audio = [haySub ? 'japonés' : null, hayDub ? 'inglés' : null].filter(Boolean).join(' · ')
  const subs = srvs.length ? await fetchSubtitleLanguages(srvs[0].url, epUrl) : []
  const subsEs = subs.filter((l) => /spanish/i.test(l))

  let coverBuffer = null
  try {
    const coverUrl = await getCover(titulo, slug, epNum) || imgUrl
    if (coverUrl) {
      const buf = await httpGet(coverUrl, { responseType: 'buffer', timeout: 10_000 })
      if (Buffer.isBuffer(buf) && buf.length > 512) coverBuffer = buf
    }
  } catch (err) {
    console.warn(`[re-notify] No se pudo obtener la portada de ${titulo}: ${err.message}`)
  }

  const caption = [
    `> *${titulo}*`,
    `> Episodio ${zeroPad(epNum)}`,
    audio ? `> Audio: ${audio}` : null,
    subsEs.length ? `> Subs: ${subsEs.join(' · ')}` : (subs.length ? '> Subs: inglés' : null),
    `> ${epUrl}`,
  ].filter(Boolean).join('\n')
  if (coverBuffer) await enviarConReintento(chatId, { image: coverBuffer, caption })
  else await enviarConReintento(chatId, { text: caption })

  let sizeMB = 0
  const embed = srvs[0]?.url
  if (embed) {
    await fsp.mkdir(TEMP_VIDEOS_DIR, { recursive: true })
    const tmpDir = path.join(TEMP_VIDEOS_DIR, `re_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`)
    await fsp.mkdir(tmpDir, { recursive: true })
    try {
      const fileName = buildFileName(titulo, epNum, slug)
      const videoPath = path.join(tmpDir, fileName)
      const dl = await descargarFlix(embed, videoPath)
      try {
        const remuxPath = path.join(tmpDir, `remux-${fileName}`)
        const via = await remuxSeleccionado(videoPath, remuxPath)
        const st = await fsp.stat(remuxPath)
        if (st.size >= MIN_VALID_BYTES) {
          await fsp.rename(remuxPath, videoPath)
          console.log(`[re-notify] Remux ${via} OK: ${titulo} ep ${epNum}`)
        }
      } catch (err) {
        console.warn(`[re-notify] Remux falló, se envía original: ${err.message}`)
      }
      sizeMB = Number(((await fsp.stat(videoPath)).size / 1024 / 1024).toFixed(1))
      let jpegThumbnail
      try { jpegThumbnail = await jpegThumbnailLibrary.createJpegThumbnail(videoPath) } catch (_) {}
      await enviarConReintento(chatId, {
        document: { url: videoPath },
        fileName,
        mimetype: 'video/x-matroska',
        jpegThumbnail,
        caption: `> *${titulo}*\n> Episodio ${zeroPad(epNum)} · ${sizeMB} MB`,
      })
    } catch (err) {
      console.warn(`[re-notify] Descarga falló para ${titulo} ep ${epNum}: ${err.message}`)
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    }
  }
  global.reLastSent = { titulo, epNum, at: Date.now(), sizeMB }
  console.log(`[re-notify] 🚀 Enviado: ${titulo} ep ${epNum} (${sizeMB} MB, audio: ${audio || '?'}, subs ES: ${subsEs.length})`)
}

function removeQueueItem(item) {
  const idx = global.reEpisodeQueue.indexOf(item)
  if (idx !== -1) global.reEpisodeQueue.splice(idx, 1)
  global.reQueuedIds.delete(`${item.chatId}:${item.ep.id}`)
}

async function procesarCola() {
  if (global.reQueueRunning || !global.reEpisodeQueue.length) return
  global.reQueueRunning = true
  try {
    while (global.reEpisodeQueue.length) {
      const item = global.reEpisodeQueue[0]
      const { chatId, ep } = item
      global.reCurrentJob = { chatId, titulo: ep.titulo, epNum: ep.epNum, startedAt: Date.now() }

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
          global.reLastError = null

          const seen = loadSeen()
          if (!Array.isArray(seen[chatId])) seen[chatId] = []
          if (!seen[chatId].includes(ep.id)) seen[chatId].push(ep.id)
          if (seen[chatId].length > MAX_SEEN_PER_CHAT) seen[chatId] = seen[chatId].slice(-MAX_SEEN_PER_CHAT)
          saveSeen(seen)
        } catch (err) {
          global.reLastError = { message: err.message, at: Date.now() }
          const transient = TRANSIENT_SEND_ERROR_RE.test(String(err?.message || ''))
          if (transient && intento < 3) {
            await sleep(intento * 120_000)
          } else if (transient && (item.requeues || 0) < MAX_REQUEUES) {
            item.requeues = (item.requeues || 0) + 1
            const idx = global.reEpisodeQueue.indexOf(item)
            if (idx !== -1) global.reEpisodeQueue.splice(idx, 1)
            global.reEpisodeQueue.push(item)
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

      global.reCurrentJob = null
      if (global.reEpisodeQueue.length) await sleep(QUEUE_DELAY_MS)
    }
  } finally {
    global.reCurrentJob = null
    global.reQueueRunning = false
  }
}

async function checkNuevosEpisodios(chatId, { throwOnError = false } = {}) {
  if (global.reCheckingChats.has(chatId)) return { skipped: true, queued: 0 }
  global.reCheckingChats.add(chatId)
  try {
    let lista = []
    try {
      lista = await fetchLatestEpisodesRE()
      global.reLastCheckAt = Date.now()
      global.reLastError = null
      global.reFailStreak = 0
      console.log(`[re-notify] Revisión OK: ${lista.length} episodios en portada`)
    } catch (err) {
      global.reLastCheckAt = Date.now()
      global.reLastError = { message: err.message, at: Date.now() }
      global.reFailStreak = (global.reFailStreak || 0) + 1
      console.warn(`[re-notify] Chequeo falló (${global.reFailStreak} seguidos): ${err.message}`)
      if (global.reFailStreak === 5 && global.reConn) {
        try { await global.reConn.sendMessage(OWNER_JID, { text: `⚠️ re-notify lleva 5 revisiones fallando seguidas.\n> ${err.message}` }) } catch (_) {}
      }
      if (throwOnError) throw err
      return { skipped: false, queued: 0 }
    }

    if (!lista.length) return { skipped: false, queued: 0 }

    const seen = loadSeen()
    if (!Array.isArray(seen[chatId])) seen[chatId] = []
    const seenSet = new Set(seen[chatId])
    // Portada viene nuevo→viejo; se encola viejo→nuevo como en jk.
    const nuevos = lista.filter((e) => !seenSet.has(e.id) && !global.reQueuedIds.has(`${chatId}:${e.id}`)).reverse()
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
      global.reEpisodeQueue.push({ chatId, ep, requeues: 0 })
      global.reQueuedIds.add(`${chatId}:${ep.id}`)
    }
    procesarCola().catch(() => {})
    return { skipped: false, queued: nuevos.length }
  } finally {
    global.reCheckingChats.delete(chatId)
  }
}

// ─── Programador y watchdog ───────────────────────────────────────────────────

function iniciarNotificador(chatId, conn, intervalMin = CHECK_INTERVAL_DEFAULT) {
  if (conn) global.reConn = conn
  if (global.reActiveChats.has(chatId)) clearTimeout(global.reActiveChats.get(chatId).timer)
  const tick = () => {
    if (global.reConn) checkNuevosEpisodios(chatId).catch(() => {})
    const hora = new Date().getHours()
    const factor = (hora >= 1 && hora < 7) ? 3 : 1
    const t = setTimeout(tick, intervalMin * factor * 60 * 1000)
    t.unref?.()
    const entry = global.reActiveChats.get(chatId)
    if (entry) entry.timer = t
  }
  const timer = setTimeout(tick, intervalMin * 60 * 1000)
  timer.unref?.()
  global.reActiveChats.set(chatId, { timer, intervalMin, startedAt: Date.now() })
  const state = loadState()
  state[chatId] = { intervalMin, startedAt: Date.now() }
  saveState(state)
}

function detenerNotificador(chatId) {
  const entry = global.reActiveChats.get(chatId)
  if (entry) {
    clearTimeout(entry.timer)
    global.reActiveChats.delete(chatId)
  }
  const state = loadState()
  delete state[chatId]
  saveState(state)
}

function restaurarNotificadores(conn) {
  if (!conn) return
  for (const [chatId, cfg] of Object.entries(loadState())) {
    if (!global.reActiveChats.has(chatId)) {
      iniciarNotificador(chatId, conn, cfg?.intervalMin || CHECK_INTERVAL_DEFAULT)
    }
  }
}

if (!IS_TEST_RUN) {
  if (global.reWatchdog) clearInterval(global.reWatchdog)
  global.reWatchdog = setInterval(() => restaurarNotificadores(global.reConn), 2 * 60 * 1000)
  global.reWatchdog.unref?.()
}

// ─── Handler de comandos ──────────────────────────────────────────────────────

const handler = async (m, { conn, text, usedPrefix, command }) => {
  if (conn) global.reConn = conn

  if (command === 're-start') {
    const min = parseInt(text?.trim(), 10)
    const intervalMin = (!Number.isNaN(min) && min >= 5 && min <= 60) ? min : CHECK_INTERVAL_DEFAULT
    iniciarNotificador(m.chat, conn, intervalMin)
    await conn.sendMessage(m.chat, {
      text: `✅ *Notificador Re:ANIME activado*\n\n╭━━━━━━〔 📡 〕━━━━━━\n┃ ⏱️ Intervalo: *${intervalMin} min*\n┃ 🇯🇵 ${SOURCE_LABEL}\n┃ 💬 Chat registrado\n╰━━━━━━━━━━━━━━━━━━\n\n_Usa ${usedPrefix}re-stop para detener._`,
    }, { quoted: m })

    try {
      const lista = await fetchLatestEpisodesRE()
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
        text: `📋 *${lista.length}* episodios de Re:ANIME registrados como base.\n_Solo los nuevos se enviarán._`,
      }, { quoted: m })
    } catch (err) {
      await conn.sendMessage(m.chat, { text: `⚠️ Chequeo inicial falló: ${err.message}` }, { quoted: m })
    }
    return
  }

  if (command === 're-stop') {
    if (!global.reActiveChats.has(m.chat)) return m.reply('ℹ️ El notificador no estaba activo.')
    detenerNotificador(m.chat)
    return m.reply(`🛑 *Notificador detenido.*\n_Usa ${usedPrefix}re-start para reactivar._`)
  }

  if (command === 're-status') {
    const active = global.reActiveChats.has(m.chat)
    const entry = global.reActiveChats.get(m.chat)
    const cola = global.reEpisodeQueue.filter((i) => i.chatId === m.chat)
    const vistos = (loadSeen()[m.chat] || []).length
    const job = global.reCurrentJob
    const lines = [
      '📡 *Estado Re:ANIME*',
      '',
      active ? `✅ *Activo* — cada ${entry.intervalMin} min` : '🔴 *Inactivo*',
      '🌐 Cliente HTTP: *fetch nativo (directo, sin proxy)*',
      `📋 Cola: *${cola.length}* pendiente(s)`,
      `🔵 Procesando: *${global.reQueueRunning ? 'Sí' : 'No'}*${job ? ` (${job.titulo} ep ${zeroPad(job.epNum)})` : ''}`,
      `👁️ Vistos: *${vistos}*`,
      global.reLastCheckAt ? `🕒 Último chequeo: *${formatClock(global.reLastCheckAt)}*` : null,
      global.reLastSent ? `🚀 Último envío: *${global.reLastSent.titulo}* ep ${zeroPad(global.reLastSent.epNum)}` : null,
      global.reLastError ? `⚠️ Último error: _${global.reLastError.message.slice(0, 180)}_` : null,
    ].filter((line) => line !== null)
    return m.reply(lines.join('\n'))
  }

  if (command === 're-queue') {
    if (!global.reEpisodeQueue.length) return m.reply('✅ Cola vacía.')
    const lines = global.reEpisodeQueue.map((item, idx) =>
      `${idx + 1}. *${item.ep.titulo}* ep ${zeroPad(item.ep.epNum)}${item.chatId === m.chat ? ' ← este chat' : ''}`,
    )
    return m.reply(`📋 *Cola (${global.reEpisodeQueue.length}):*\n\n${lines.join('\n')}`)
  }

  if (command === 're-flush') {
    const removed = global.reEpisodeQueue.filter((i) => i.chatId === m.chat)
    global.reEpisodeQueue = global.reEpisodeQueue.filter((i) => i.chatId !== m.chat)
    for (const item of removed) {
      global.reQueuedIds.delete(`${item.chatId}:${item.ep.id}`)
    }
    return m.reply(`🗑️ *${removed.length}* episodio(s) eliminado(s) de la cola.`)
  }

  if (command === 're-unblock') {
    const estaba = global.reQueueRunning
    global.reQueueRunning = false
    global.reCurrentJob = null
    procesarCola().catch(() => {})
    return m.reply(`🔓 Cola desbloqueada${estaba ? ' (estaba trabada)' : ''}.`)
  }

  if (command === 're-servers') {
    const candidate = String(text || '').trim().match(/https?:\/\/[^\s<>"']+/i)?.[0] || String(text || '').trim()
    const episode = parseReEpisodeUrl(candidate, `${RE_URL}/`)
    if (!episode) {
      return m.reply(`❌ Envía una URL de episodio de Re:ANIME.\nEjemplo: *${usedPrefix}re-servers https://reanime.cz/watch/blue-box-season-2-3m552p?ep=11*`)
    }
    try {
      const servers = await scrapeServidoresRE(episode)
      if (!servers.length) return m.reply('❌ No encontré servidores en ese episodio.')
      const lines = servers.map((server, index) =>
        `${index + 1}. *${server.nombre}* · ${server.kind}\n${server.url}`,
      )
      return m.reply(`🔗 *Servidores de ${episode.slug} · episodio ${episode.epNum}*\n\n${lines.join('\n\n')}`)
    } catch (err) {
      return m.reply(`❌ No pude leer los servidores de Re:ANIME:\n${String(err?.message || err).slice(0, 500)}`)
    }
  }

  if (command === 're-check') {
    await m.reply('🔍 Chequeando Re:ANIME...')
    try {
      const result = await checkNuevosEpisodios(m.chat, { throwOnError: true })
      if (result.skipped) return m.reply('⏳ Ya hay un chequeo en curso para este chat.')
      if (!result.queued) return m.reply('✅ Sin episodios nuevos.')
    } catch (err) {
      return m.reply(`❌ Error al chequear Re:ANIME:\n${err.message}`)
    }
    return
  }

  if (command === 're-interval') {
    const min = parseInt(text?.trim(), 10)
    if (Number.isNaN(min) || min < 5 || min > 60) {
      return m.reply(`❌ Número entre *5* y *60*.\nEj: ${usedPrefix}re-interval 15`)
    }
    if (!global.reActiveChats.has(m.chat)) return m.reply(`⚠️ Usa *${usedPrefix}re-start* primero.`)
    iniciarNotificador(m.chat, conn, min)
    return m.reply(`⏱️ Intervalo actualizado a *${min} minutos*.`)
  }

  if (command === 're-example') {
    const cantidad = Math.min(Math.max(parseInt(text?.trim(), 10) || 1, 1), 10)
    await m.reply(`🔍 Obteniendo los *${cantidad}* episodio(s) más reciente(s) de *Re:ANIME*...`)
    let lista
    try {
      lista = await fetchLatestEpisodesRE()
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
      if (!global.reQueuedIds.has(key)) {
        global.reEpisodeQueue.push({ chatId: m.chat, ep, requeues: 0 })
        global.reQueuedIds.add(key)
      }
    }
    procesarCola().catch(() => {})
  }
}

handler.command = /^(re-start|re-stop|re-status|re-check|re-queue|re-flush|re-unblock|re-servers|re-interval|re-example)$/i
handler.tags = ['anime', 'notificaciones']
handler.help = [
  're-start [min]',
  're-stop',
  're-status',
  're-check',
  're-queue',
  're-flush',
  're-unblock',
  're-servers <URL>',
  're-interval <min>',
  're-example [N]',
]
handler.before = async (_m, { conn }) => {
  if (conn) global.reConn = conn
  restaurarNotificadores(conn)
}

export default handler
