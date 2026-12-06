// Crunchy-automatic.js — Auto-descarga de episodios nuevos de Crunchyroll.
//
// Este plugin consume episodios nuevos del sondeo de Crunchyroll-notify, los
// encola, descarga con AniDL, renombra con el romaji de AniList y distribuye
// solo a sus grupos de auto-descarga. No envía avisos ni cambia sus destinos.
//
// El notifier avisa a este plugin con globalThis.__crAutoDlEnqueue
// (registrado al cargar el plugin). Cola en tmp/cr-notify/crunchyroll-autodl.json.
// Comandos (solo dueño): cr -dl (estado, cola y grupos; el primero es central),
// cr -on/-off (agregar o quitar el grupo actual), cr -test [ID] (prueba manual).
// crdl [on|off|clear|test] se mantiene como compatibilidad con el comando anterior.
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, statfsSync, unlinkSync, writeFileSync } from 'fs'
import { join, dirname, basename, extname } from 'path'
import { homedir } from 'os'
import { fileURLToPath } from 'url'
import {
  parseOptions,
  buildCommand,
  normalizeDubLanguage,
  resolveAniDLSetup,
  runAniDLDownload,
} from '../../../src/rikka-support/libraries/anidl.js'
import { getCronIntervalMs, getLatestEpisodes, getSeriesTitle } from './crunchyroll-notify.js'
import jpegThumbnail from '../../../src/rikka-support/libraries/jpeg-thumbnail.cjs'
import { compressDw4 } from '../../../src/rikka-support/libraries/dw4-compress.js'
import axios from 'axios'
import https from 'https'
import { generateForwardMessageContent, generateWAMessageFromContent } from 'baileys'

const __dirname = dirname(fileURLToPath(import.meta.url))
const IS_TEST_CONTEXT = Boolean(process.env.NODE_TEST_CONTEXT)
const TMP_DIR = join(__dirname, '../../../tmp/cr-notify')
const CFG_PATH = join(TMP_DIR, 'crunchyroll-cfg.json')
const QUEUE_PATH = join(TMP_DIR, 'crunchyroll-autodl.json')
const SEEN_PATH = join(TMP_DIR, 'crunchyroll-autodl-seen.json')
const STATS_PATH = join(TMP_DIR, 'crunchyroll-autodl-stats.json')
const FAILED_PATH = join(TMP_DIR, 'crunchyroll-autodl-failed.json')

const WORKER_INTERVAL_MS = 20_000
const WATCHDOG_INTERVAL_MS = 60_000
const MAX_QUEUE = 50
const MAX_ATTEMPTS = 3
const FAILURE_COOLDOWN_MS = 6 * 60 * 60_000
const MAX_SEEN_EPISODES = 1000
const MAX_DELIVERY_HISTORY = 500
const MIN_FREE_BYTES = 2 * 1024 ** 3
const INLINE_VIDEO_MAX_BYTES = 64 * 1024 * 1024

// Estado global: sobrevive a recargas del plugin.
const runtime = globalThis.__crAutoDl ??= {
  queue: null, running: false, current: null, lastError: null,
  timer: null, watchdogTimer: null,
  started: false, lastDetected: null, connection: null,
  lastErrorNotice: null, lastErrorNoticeAt: 0,
}
runtime.watchdogTimer ??= null
runtime.lastDetected ??= null
runtime.lastErrorAt ??= 0

function loadCfg() {
  try {
    const cfg = JSON.parse(readFileSync(CFG_PATH, 'utf-8'))
    if (!Array.isArray(cfg.targetJids)) cfg.targetJids = cfg.targetJids ? [cfg.targetJids] : []
    if (!Array.isArray(cfg.autoDlJids)) cfg.autoDlJids = []
    return cfg
  } catch { return { targetJids: [], autoDlJids: [] } }
}
function saveCfg(cfg) {
  try {
    if (!existsSync(TMP_DIR)) mkdirSync(TMP_DIR, { recursive: true })
    const tmp = `${CFG_PATH}.tmp-${process.pid}-${Date.now()}`
    // El notifier comparte este archivo y guarda aquí tokens OAuth.
    writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 })
    renameSync(tmp, CFG_PATH)
  } catch {}
}

function loadQueue() {
  if (runtime.queue) return runtime.queue
  try {
    const data = JSON.parse(readFileSync(QUEUE_PATH, 'utf-8'))
    runtime.queue = Array.isArray(data) ? data : []
  } catch { runtime.queue = [] }
  return runtime.queue
}
function saveQueue() {
  try {
    if (!existsSync(TMP_DIR)) mkdirSync(TMP_DIR, { recursive: true })
    const tmp = `${QUEUE_PATH}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, JSON.stringify(runtime.queue || [], null, 2))
    renameSync(tmp, QUEUE_PATH)
  } catch {}
}

function loadAutoDlSeen() {
  try {
    const data = JSON.parse(readFileSync(SEEN_PATH, 'utf-8'))
    return Array.isArray(data) ? data.filter(id => typeof id === 'string') : null
  } catch { return null }
}
function saveAutoDlSeen(ids) {
  try {
    if (!existsSync(TMP_DIR)) mkdirSync(TMP_DIR, { recursive: true })
    const tmp = `${SEEN_PATH}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, JSON.stringify([...new Set(ids)].slice(0, MAX_SEEN_EPISODES)))
    renameSync(tmp, SEEN_PATH)
  } catch {}
}

function readJsonFile(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf-8')) } catch { return fallback }
}
function writeJsonAtomic(file, value) {
  try {
    if (!existsSync(TMP_DIR)) mkdirSync(TMP_DIR, { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, JSON.stringify(value, null, 2))
    renameSync(tmp, file)
    return true
  } catch (error) {
    console.error(`[Crunchy-automatic] No se pudo guardar ${basename(file)}: ${error.message}`)
    return false
  }
}
function loadDeliveryStats() {
  const stats = readJsonFile(STATS_PATH, {}) || {}
  return {
    total: Number(stats.total) || 0,
    deliveries: Array.isArray(stats.deliveries) ? stats.deliveries.filter(item => item && Number.isFinite(Number(item.at))) : [],
    lastSent: stats.lastSent && typeof stats.lastSent === 'object' ? stats.lastSent : null,
    lastError: stats.lastError && typeof stats.lastError === 'object' ? stats.lastError : null,
    lastDetected: stats.lastDetected && typeof stats.lastDetected === 'object' ? stats.lastDetected : null,
  }
}
function recordAutoDlDetection(ep) {
  const detected = { episodeId: String(ep?.id || ''), title: String(ep?.series || 'Sin título'), episode: ep?.epNum ?? '', season: ep?.seasonNumber ?? null, at: Date.now() }
  runtime.lastDetected = { episode: ep, at: detected.at }
  const stats = loadDeliveryStats()
  stats.lastDetected = detected
  writeJsonAtomic(STATS_PATH, stats)
}
function recordAutoDlSuccess(ep, groupCount, durationMs) {
  const stats = loadDeliveryStats()
  const delivery = {
    episodeId: String(ep?.id || ''),
    title: String(ep?.series || 'Sin título'),
    episode: ep?.epNum ?? '',
    season: ep?.seasonNumber ?? null,
    at: Date.now(),
    groupCount: Number(groupCount) || 0,
    durationMs: Math.max(0, Number(durationMs) || 0),
  }
  stats.total++
  stats.lastSent = delivery
  stats.deliveries = [...stats.deliveries, delivery].slice(-MAX_DELIVERY_HISTORY)
  writeJsonAtomic(STATS_PATH, stats)
}
function recordAutoDlError(ep, error) {
  const stats = loadDeliveryStats()
  stats.lastError = {
    message: String(error?.message || error || 'Error desconocido').slice(0, 300),
    title: String(ep?.series || ep?.id || 'Episodio desconocido'),
    episode: ep?.epNum ?? '',
    at: Date.now(),
  }
  writeJsonAtomic(STATS_PATH, stats)
}

// Errores: solo al primer grupo configurado (el central). Los demás grupos
// quedan limpios: nunca reciben avisos de error.
async function notifyCentralError(text) {
  const targets = getAutoDlTargets(loadCfg())
  const central = targets[0]
  if (!central) return false
  try {
    await withLiveSocket(live => live.sendMessage(central, { text }))
    return true
  } catch (err) {
    console.error(`[Crunchy-automatic] No se pudo avisar el error al grupo central: ${err.message}`)
    return false
  }
}
function loadAutoDlFailures() {
  const value = readJsonFile(FAILED_PATH, {})
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}
function getAutoDlCooldowns() {
  const failures = loadAutoDlFailures()
  const now = Date.now()
  let changed = false
  for (const [id, entry] of Object.entries(failures)) {
    if (!entry || now - Number(entry.at || 0) >= FAILURE_COOLDOWN_MS) {
      delete failures[id]
      changed = true
    }
  }
  if (changed) writeJsonAtomic(FAILED_PATH, failures)
  return failures
}
function setAutoDlCooldown(id, error) {
  if (!id) return
  const failures = loadAutoDlFailures()
  failures[String(id)] = { at: Date.now(), error: String(error?.message || error || '').slice(0, 300) }
  writeJsonAtomic(FAILED_PATH, failures)
}
function clearAutoDlCooldown(id) {
  const failures = loadAutoDlFailures()
  if (!Object.hasOwn(failures, String(id))) return
  delete failures[String(id)]
  writeJsonAtomic(FAILED_PATH, failures)
}
function forgetAutoDlSeen(id) {
  const seen = loadAutoDlSeen() || []
  const next = seen.filter(value => value !== String(id))
  if (next.length !== seen.length) saveAutoDlSeen(next)
}

function socketSirve(sock) {
  if (!sock || typeof sock.sendMessage !== 'function') return false
  const ws = sock.ws
  if (ws && typeof ws.isOpen === 'boolean') return ws.isOpen
  if (ws && typeof ws.readyState === 'number') return ws.readyState === 1
  return true
}
function getAutoDlConn() {
  for (const candidate of [global.conn, global.crConn, runtime.connection]) {
    if (socketSirve(candidate)) return candidate
  }
  return null
}
const CONNECTION_ERROR_RE = /connection closed|stream errored|timed out|econnreset|econnrefused|socket hang up|precondition required|connection lost|websocket.*closed|not connected|not open/i
const SOCKET_RETRY_WAITS_MS = [0, 10_000, 30_000, 60_000]
async function withLiveSocket(send) {
  let lastError = null
  for (let attempt = 0; attempt < SOCKET_RETRY_WAITS_MS.length; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, SOCKET_RETRY_WAITS_MS[attempt]))
    const conn = getAutoDlConn()
    if (!conn) {
      lastError = new Error('Connection Closed')
      continue
    }
    try { return await send(conn) } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
      if (!CONNECTION_ERROR_RE.test(lastError.message)) throw lastError
      // La operación pudo llegar a WhatsApp aunque se perdiera su ACK. No la
      // repetimos aquí; la cola la reintentará más tarde, con el riesgo residual
      // de duplicado propio de los envíos sin clave idempotente del proveedor.
      lastError.deliveryAmbiguous = true
      throw lastError
    }
  }
  throw lastError || new Error('Connection Closed')
}

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes
  let unit = 'B'
  for (const u of units) { value /= 1024; unit = u; if (value < 1024) break }
  return `${value.toFixed(1)} ${unit}`
}

// Nombre del archivo enviado, con el romaji de AniList (ep.series):
//   01 🇯🇵 Shingeki no Kyojin Sub Español -CR (720p) [[𝗖𝗜𝗗]].mp4
//   01 T2 🇯🇵 Shingeki no Kyojin Sub Español -CR (720p) [[𝗖𝗜𝗗]].mp4
//   01 🇲🇽 Shingeki no Kyojin Español Latino 🇲🇽 -CR (720p) [[𝗖𝗜𝗗]].mp4
//   01 T4 🇲🇽 Shingeki no Kyojin Español Latino 🇲🇽 -CR (720p) [[𝗖𝗜𝗗]].mp4
//   01 🇪🇸 Shingeki no Kyojin Español Castellano 🇪🇸 -CR (720p) [[𝗖𝗜𝗗]].mp4
//   01 T3 🇪🇸 Shingeki no Kyojin Español Castellano 🇪🇸 -CR (720p) [[𝗖𝗜𝗗]].mp4
// Temporada solo si hay (T2, T3, T4…); la T1 no lleva marca.
const AUTO_DL_AUDIO = {
  'ja-JP': { flag: '🇯🇵', label: 'Sub Español' },
  'es-419': { flag: '🇲🇽', label: 'Español Latino 🇲🇽' },
  'es-ES': { flag: '🇪🇸', label: 'Español Castellano 🇪🇸' },
}
const AUTO_DL_AUDIO_FALLBACK = {
  'en-US': { flag: '🇺🇸', label: 'Inglés 🇺🇸' },
  'en-GB': { flag: '🇬🇧', label: 'Inglés 🇬🇧' },
  'pt-BR': { flag: '🇧🇷', label: 'Portugués BR 🇧🇷' },
  'pt-PT': { flag: '🇵🇹', label: 'Portugués 🇵🇹' },
  'fr-FR': { flag: '🇫🇷', label: 'Francés 🇫🇷' },
  'de-DE': { flag: '🇩🇪', label: 'Alemán 🇩🇪' },
  'it-IT': { flag: '🇮🇹', label: 'Italiano 🇮🇹' },
  'ru-RU': { flag: '🇷🇺', label: 'Ruso 🇷🇺' },
  'zh-CN': { flag: '🇨🇳', label: 'Chino 🇨🇳' },
  'ko-KR': { flag: '🇰🇷', label: 'Coreano 🇰🇷' },
  'ar-SA': { flag: '🇸🇦', label: 'Árabe 🇸🇦' },
  'id-ID': { flag: '🇮🇩', label: 'Indonesio 🇮🇩' },
  'ms-MY': { flag: '🇲🇾', label: 'Malayo 🇲🇾' },
  'th-TH': { flag: '🇹🇭', label: 'Tailandés 🇹🇭' },
  'vi-VN': { flag: '🇻🇳', label: 'Vietnamita 🇻🇳' },
  'hi-IN': { flag: '🇮🇳', label: 'Hindi 🇮🇳' },
}

function sanitizeFileNamePart(text) {
  return String(text || '')
    .replace(/[:\\/]/g, ' - ')
    .replace(/[*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

// Temporadas en cualquier forma: número (season_number de la API),
// "Season 2", "2nd Season", "Temporada 3", "Segunda Temporada",
// "T2"/"S2", romanos ("III", "XV") o "Part 2" — todo resuelto a T<n>.
const ROMAN_RE = /^M{0,3}(CM|CD|D?C{0,3})(XC|XL|L?X{0,3})(IX|IV|V?I{0,3})$/
const ROMAN_VALUES = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 }
function romanToInt(roman) {
  const upper = String(roman || '').toUpperCase()
  if (!upper || !ROMAN_RE.test(upper)) return null
  let total = 0
  for (let i = 0; i < upper.length; i++) {
    const value = ROMAN_VALUES[upper[i]]
    const next = ROMAN_VALUES[upper[i + 1]] || 0
    total += value < next ? -value : value
  }
  return total > 0 && total <= 30 ? total : null
}

const WORD_NUMBERS_EN = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 }
const WORD_ORDINALS_EN = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10 }
const WORD_ORDINALS_ES = { primera: 1, segunda: 2, tercera: 3, cuarta: 4, quinta: 5, sexta: 6, séptima: 7, octava: 8, novena: 9, décima: 10 }

function cleanSeasonText(text, match) {
  let out = String(text || '')
  if (match?.index !== undefined && match[0]) {
    out = out.slice(0, match.index) + out.slice(match.index + match[0].length)
  }
  return out
    .replace(/\(\s*\)/g, '')
    .replace(/\[\s*\]/g, '')
    .replace(/\s+[-–—,]\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

// Detecta la temporada escrita en un texto. Devuelve { number, cleaned }
// (cleaned = el texto sin la frase de temporada) o null si no hay nada.
function parseSeasonText(text) {
  const raw = String(text || '')
  if (!raw.trim()) return null
  const patterns = [
    // "Season 2" / "Temporada 3" / "Season Two" / "Temporada Dos"
    { re: /\b(?:Season|Temporada)\s+(\d{1,2})\b/i, number: (m) => Number(m[1]) },
    { re: /\b(?:Season|Temporada)\s+(One|Two|Three|Four|Five|Six|Seven|Eight|Nine|Ten)\b/i, number: (m) => WORD_NUMBERS_EN[m[1].toLowerCase()] },
    // "2nd Season" / "3rd Season"
    { re: /\b(\d{1,2})(?:st|nd|rd|th)\s+Season\b/i, number: (m) => Number(m[1]) },
    // "Second Season" / "Third Season"
    { re: /\b(First|Second|Third|Fourth|Fifth|Sixth|Seventh|Eighth|Ninth|Tenth)\s+Season\b/i, number: (m) => WORD_ORDINALS_EN[m[1].toLowerCase()] },
    // "2ª Temporada" / "Segunda Temporada"
    { re: /\b(\d{1,2})[ªº]?\s+Temporada\b/i, number: (m) => Number(m[1]) },
    { re: /\b(Primera|Segunda|Tercera|Cuarta|Quinta|Sexta|Séptima|Octava|Novena|Décima)\s+Temporada\b/i, number: (m) => WORD_ORDINALS_ES[m[1].toLowerCase()] },
    // "Season III" / "Temporada XV"
    { re: /\b(?:Season|Temporada)\s+([IVXLCDM]+)\b/i, number: (m) => romanToInt(m[1]) },
    // "T2" / "S2" / "R2" / "T 2"
    { re: /\b([TSR])\s?(\d{1,2})\b/i, number: (m) => Number(m[2]) },
    // Romano suelto al final del título: "DanMachi III", "Symphogear XV"
    { re: /\s+([IVXLCDM]+)\s*$/i, number: (m) => { const v = romanToInt(m[1]); return v !== null && v >= 2 ? v : null } },
    // Último recurso: "Part 2" / "Cour 2" / "Parte 2"
    { re: /\b(?:Part|Cour|Parte)\s+(\d{1,2})\b/i, number: (m) => Number(m[1]) },
  ]
  for (const { re, number } of patterns) {
    const match = raw.match(re)
    if (!match) continue
    const value = number(match)
    if (!Number.isFinite(value) || value < 1 || value > 30) continue
    return { number: value, cleaned: cleanSeasonText(raw, match) }
  }
  return null
}

// Resuelve la temporada de un episodio y limpia el romaji.
// Prioridad: season_number de la API, luego el texto del season_title,
// el romaji y el título en inglés. La T solo se pone si es mayor que 1.
function resolveSeason(ep) {
  const romaji = String(ep?.series || ep?.seriesTitleEn || 'Sin título')
  const num = Number(ep?.seasonNumber)
  let number = Number.isFinite(num) && num > 0 ? num : null
  let cleaned = romaji
  const inRomaji = parseSeasonText(romaji)
  if (inRomaji) {
    cleaned = inRomaji.cleaned
    if (number === null) number = inRomaji.number
  }
  if (number === null) {
    for (const text of [ep?.seasonTitle, ep?.seriesTitleEn]) {
      const found = text ? parseSeasonText(String(text)) : null
      if (found) { number = found.number; break }
    }
  }
  return { number, title: sanitizeFileNamePart(cleaned) || 'Sin título' }
}

function buildAutoDlFileName(ep, ext = '.mp4', quality = '720p') {
  const num = String(ep?.epNum ?? 0).padStart(2, '0')
  const { number: season, title: romaji } = resolveSeason(ep)
  const seasonPart = season !== null && season > 1 ? ` T${season}` : ''
  const audio = AUTO_DL_AUDIO[ep?.audioLocale] || AUTO_DL_AUDIO_FALLBACK[ep?.audioLocale] || { flag: '🌐', label: String(ep?.audioLocale || 'Audio') }
  const cleanExt = String(ext || '.mp4').toLowerCase().startsWith('.') ? String(ext).toLowerCase() : '.mp4'
  return `${num}${seasonPart} ${audio.flag} ${romaji} ${audio.label} -CR (${quality}) [[𝗖𝗜𝗗]]${cleanExt}`
}

function enqueueAutoDl(notification) {
  if (!notification || notification.type !== 'episode') return false
  const ep = notification.episode
  if (!ep?.id) return false
  if (String(loadDeliveryStats().lastDetected?.episodeId || '') !== String(ep.id)) recordAutoDlDetection(ep)
  const cfg = loadCfg()
  if (cfg.autoDl === false || !getAutoDlTargets(cfg).length) return false
  const episodeId = String(ep.id)
  if (getAutoDlCooldowns()[episodeId]) return false
  const queue = loadQueue()
  const seen = loadAutoDlSeen() || []
  if (queue.some(item => item.key === notification.key || String(item.episodeId) === episodeId)) {
    saveAutoDlSeen([...seen, episodeId])
    return false
  }
  if (seen.includes(episodeId)) return false
  if (queue.length >= MAX_QUEUE) {
    console.warn(`[Crunchy-automatic] Cola llena (${MAX_QUEUE}); no se encoló ${ep.id}.`)
    return false
  }
  queue.push({
    key: notification.key,
    episodeId: ep.id,
    episode: ep,
    enqueuedAt: Date.now(),
    attempts: 0,
    lastError: null,
  })
  saveQueue()
  saveAutoDlSeen([...seen, episodeId])
  console.log(`[Crunchy-automatic] Encolado ${ep.series || ''} Ep ${ep.epNum ?? ''} (${ep.id}) — cola: ${queue.length}.`)
  return true
}

// Portada del episodio: primero la de AniList y, si no sirve, la imagen
// de Crunchyroll del episodio. Se envía como mensaje de imagen aparte,
// antes del video (no como miniatura). Se cachea por URL en
// tmp/cr-notify/covers/ para no bajarla en cada episodio de la misma serie.
// Nunca lanza: sin portada el video se envía igual, sin imagen.
const COVERS_DIR = join(TMP_DIR, 'covers')
const MAX_COVER_BYTES = 1024 * 1024
const MAX_COVER_SOURCE_BYTES = 15 * 1024 * 1024
function coverCachePath(url) {
  let hash = 5381
  for (let i = 0; i < url.length; i++) hash = ((hash << 5) + hash + url.charCodeAt(i)) >>> 0
  return join(COVERS_DIR, `${hash.toString(16)}.jpg`)
}
// Descarga de la portada como en search-animeinfo.js: axios con reintentos,
// User-Agent de navegador y agente IPv4 (la red del bot ya ha cortado
// handshakes TLS con fetch nativo). Devuelve { data, contentType } o null.
const coverHttpsAgent = new https.Agent({ keepAlive: false, family: 4 })
async function downloadCoverBytes(url, retries = 3) {
  let lastErr
  for (let i = 0; i < retries; i++) {
    try {
      const res = await axios.get(url, {
        responseType: 'arraybuffer',
        timeout: 20000,
        headers: { 'User-Agent': 'Mozilla/5.0' },
        httpsAgent: coverHttpsAgent,
        maxRedirects: 5,
      })
      return { data: Buffer.from(res.data), contentType: String(res.headers?.['content-type'] || '') }
    } catch (err) {
      lastErr = err
      const wait = /TLS|socket|ECONNRESET|ETIMEDOUT/.test(err.message || '')
        ? 1500 * Math.pow(2, i)
        : 500
      await new Promise(r => setTimeout(r, wait))
    }
  }
  console.warn(`[Crunchy-automatic] No se pudo bajar la portada ${url}: ${lastErr?.message || lastErr}`)
  return null
}
async function fetchCoverBytes(url) {
  try {
    if (!existsSync(COVERS_DIR)) mkdirSync(COVERS_DIR, { recursive: true })
    const cached = coverCachePath(url)
    if (existsSync(cached)) {
      const bytes = readFileSync(cached)
      if (bytes.length >= 3 && bytes.length <= MAX_COVER_BYTES && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) return bytes
    }
    const doDownload = globalThis.__crAutoDlCoverDownload || downloadCoverBytes
    const res = await doDownload(url)
    if (!res?.data) return null
    const contentType = String(res.contentType || '').toLowerCase()
    const source = Buffer.from(res.data)
    if (!source.length || source.length > MAX_COVER_SOURCE_BYTES) {
      console.warn(`[Crunchy-automatic] Portada descartada ${url}: tamaño ${source.length} bytes.`)
      return null
    }
    const isJpeg = source.length >= 3 && source[0] === 0xFF && source[1] === 0xD8 && source[2] === 0xFF
    const isKnownImage = isJpeg || (source.length >= 8 && source.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])))
      || (source.length >= 12 && source.toString('ascii', 0, 4) === 'RIFF' && source.toString('ascii', 8, 12) === 'WEBP')
      || (source.length >= 6 && /^GIF8[79]a$/.test(source.toString('ascii', 0, 6)))
    if (!isKnownImage && !contentType.startsWith('image/')) {
      console.warn(`[Crunchy-automatic] Portada descartada ${url}: no es imagen (content-type ${contentType || 'vacío'}).`)
      return null
    }
    const encode = globalThis.__crAutoDlCoverEncode || jpegThumbnail.convertImageToJpeg
    const bytes = isJpeg && source.length <= MAX_COVER_BYTES
      ? source
      : await encode(source, { maxWidth: 720, quality: 4 })
    if (!Buffer.isBuffer(bytes) || bytes.length < 3 || bytes.length > MAX_COVER_BYTES
      || bytes[0] !== 0xFF || bytes[1] !== 0xD8 || bytes[2] !== 0xFF) {
      console.warn(`[Crunchy-automatic] Portada descartada ${url}: la conversión no dio un JPEG válido.`)
      return null
    }
    try { writeFileSync(cached, bytes) } catch {}
    return bytes
  } catch (err) {
    console.warn(`[Crunchy-automatic] No se pudo bajar la portada ${url}: ${err?.message || err}`)
    return null
  }
}
async function getCoverImage(ep) {
  let seriesCover = ep?.coverImage
  if (!seriesCover && ep?.series) {
    try { seriesCover = (await getSeriesTitle(ep.series, ep.seasonNumber))?.cover || null } catch {}
  }
  // La portada estable de la serie va primero; la imagen del episodio es respaldo.
  const candidates = [seriesCover, ep?.image].map((u) => String(u || '').trim()).filter(Boolean)
  // Si la primera ronda falla (red, CDN o conversión), se reintenta una vez
  // tras una espera: una falla transitoria no debe dejar el episodio sin
  // portada para siempre. La espera se puede acortar en pruebas con
  // globalThis.__crAutoDlCoverRetryDelayMs.
  const retryDelayMs = globalThis.__crAutoDlCoverRetryDelayMs ?? 20000
  for (let round = 0; round < 2; round++) {
    for (const url of candidates) {
      const bytes = await fetchCoverBytes(url)
      if (bytes) return bytes
    }
    if (round === 0 && candidates.length) {
      console.warn(`[Crunchy-automatic] Portada sin bajar para ${ep?.series || ep?.id || 'el episodio'}; reintentando en ${Math.round(retryDelayMs / 1000)} s.`)
      await new Promise((r) => setTimeout(r, retryDelayMs))
    }
  }
  console.warn(`[Crunchy-automatic] No se encontró portada para ${ep?.series || ep?.id || 'el episodio'}; se enviará solo el video.`)
  return null
}

async function sendVideoToTargets(filePath, caption, targetJids, maxBytes, coverImage = null, videoThumbnail = null, alreadySent = {}, onDelivered = null, forceDocument = false) {
  const stat = statSync(filePath)
  const fileName = basename(filePath)
  const ext = extname(fileName).toLowerCase()
  if (stat.size > maxBytes) {
    console.warn(`[Crunchy-automatic] ${fileName} (${fmtBytes(stat.size)}) supera el límite de ${fmtBytes(maxBytes)}; no se envía.`)
    return { sent: 0, skipped: true }
  }
  const mimetype = ext === '.mkv' ? 'video/x-matroska' : ext === '.mp4' ? 'video/mp4' : 'application/octet-stream'
  const inlineVideo = ext === '.mp4' && stat.size <= INLINE_VIDEO_MAX_BYTES && !forceDocument
  const hasCover = Buffer.isBuffer(coverImage) && coverImage.length > 0
  // Los documentos (360p, forceDocument) van sin caption: solo el video
  // lleva el texto. En /cr -test el 720p conserva su caption de prueba.
  const captionField = !forceDocument && typeof caption === 'string' && caption.trim() ? { caption } : {}
  const thumb = Buffer.isBuffer(videoThumbnail) && videoThumbnail.length ? { jpegThumbnail: videoThumbnail } : {}
  const recipients = [...new Set(targetJids.filter(Boolean))]
  const prior = Array.isArray(alreadySent) ? { video: alreadySent, cover: [] } : (alreadySent || {})
  const sentJids = [...new Set((prior.video || []).filter(jid => recipients.includes(jid)))]
  const coverSentJids = [...new Set((prior.cover || []).filter(jid => recipients.includes(jid)))]
  const alreadySet = new Set(sentJids)
  const coverAlreadySet = new Set(coverSentJids)
  const failedJids = []
  const failedCoverJids = []
  let centralVideoMessage = null
  const filePayload = () => inlineVideo
    ? { video: { url: filePath }, mimetype, fileName, ...captionField, ...thumb }
    : { document: { stream: createReadStream(filePath) }, mimetype, fileName, ...captionField, ...thumb }

  for (const [index, jid] of recipients.entries()) {
    if (alreadySet.has(jid) && (!hasCover || coverAlreadySet.has(jid))) continue
    try {
      // Las portadas se mantienen como imágenes separadas y no llevan caption.
      if (hasCover && !coverAlreadySet.has(jid)) {
        try {
          await withLiveSocket(live => live.sendMessage(jid, { image: coverImage }))
          coverSentJids.push(jid)
          coverAlreadySet.add(jid)
          if (typeof onDelivered === 'function') onDelivered({ video: [...sentJids], cover: [...coverSentJids] })
        } catch (err) {
          console.error(`[Crunchy-automatic] Error enviando la portada a ${jid}: ${err.message}`)
          failedCoverJids.push(jid)
        }
      }

      // En un reintento parcial puede faltar solo la portada: si el video ya
      // llegó, no se vuelve a enviar mientras se intenta completar la imagen.
      if (alreadySet.has(jid)) continue

      let message
      if (index > 0 && centralVideoMessage) {
        try {
          message = await withLiveSocket(live => {
            if (typeof live.relayMessage !== 'function') throw new Error('FORWARD_UNAVAILABLE')
            // copyNForward del fork está roto para media: pasa el contenido
            // proto por sendMessage y este lo vuelve a preparar, tirando
            // "Invalid media type" en cada intento (16 veces en el log).
            // Reenvío manual: se toma el contenido ya subido del central,
            // se entrega con relayMessage, sin volver a subir el archivo
            // a WhatsApp. forceForward=false: el mensaje es del propio
            // bot, así que no se marca como reenviado (sin la etiqueta
            // "Reenviado" en el grupo); el archivo sigue sin re-subirse.
            const forwarded = generateForwardMessageContent(centralVideoMessage, false)
            const userJid = live.user?.jid || live.user?.id
            if (!userJid) throw new Error('FORWARD_UNAVAILABLE')
            const waMsg = generateWAMessageFromContent(jid, forwarded, { userJid })
            return live.relayMessage(jid, waMsg.message, { messageId: waMsg.key.id }).then(() => waMsg)
          })
        } catch (forwardError) {
          if (CONNECTION_ERROR_RE.test(forwardError.message)) throw forwardError
          console.warn(`[Crunchy-automatic] Reenvío central no disponible para ${jid}; envío directo: ${forwardError.message}`)
          message = await withLiveSocket(live => live.sendMessage(jid, filePayload()))
        }
      } else {
        if (index > 0 && !centralVideoMessage) {
          console.warn(`[Crunchy-automatic] No hay mensaje central disponible para ${jid} (reintento parcial); envío directo para completar la entrega.`)
        }
        message = await withLiveSocket(live => live.sendMessage(jid, filePayload()))
      }
      if (index === 0) centralVideoMessage = message || null
      sentJids.push(jid)
      alreadySet.add(jid)
      if (typeof onDelivered === 'function') onDelivered({ video: [...sentJids], cover: [...coverSentJids] })
    } catch (err) {
      console.error(`[Crunchy-automatic] Error enviando ${fileName} a ${jid}: ${err.message}`)
      failedJids.push(jid)
    }
  }
  return { sent: sentJids.length, sentJids, failedJids, failedCoverJids, skipped: false }
}

// Calidades que se envían por episodio: la 720p (-q 3) se descarga con
// AniDL; la de 360p se recomprime desde la 720p con dw4-compress.js
// (la misma compresión de /dw4, con marca By:CID). La 360p se envía como
// documento (no como video), con su nombre (360p).
// El nombre de cada archivo lleva su calidad.
const AUTO_DL_VARIANTS = [
  { label: '720p', quality: 3 },
  { label: '360p', from: '720p', asDocument: true },
]
// Opciones exactas de AniDL por audio (CID): japonés con hardsub latino,
// latino y castellano sin hardsub; todos en mp4. Los subtítulos siguen
// siendo todos (--dlsubs all, por defecto de la librería). Otros audios
// usan el mismo patrón: su dub y mp4.
function buildAutoDlOptions(ep, quality = 3) {
  const q = Number(quality) || 3
  const text = {
    'ja-JP': `mp4 -q ${q} --dubLang jpn --hslang es-419`,
    'es-419': `mp4 -q ${q} --dubLang spa-419`,
    'es-ES': `mp4 -q ${q} --dubLang spa-ES`,
  }[ep?.audioLocale]
  if (text) return parseOptions(text)
  const dub = normalizeDubLanguage(ep?.audioLocale || 'ja-JP')
  return parseOptions(`mp4 -q ${q}`, { dubLanguage: dub })
}
// Archivos ya obtenidos para un item de la cola, por calidad
// ({ '720p': ruta, '360p': ruta }). Un reintento reutiliza
// lo que ya se descargó o recomprimió en vez de volver a hacerlo todo.
// Migra el campo viejo (un solo archivo 240p): esa calidad ya no se envía,
// así que se borra el archivo y se empieza de cero.
function getDownloadedFiles(item) {
  if (!item) return {}
  if (item.downloadedFile && !item.downloadedFiles) {
    try { unlinkSync(item.downloadedFile) } catch {}
    item.downloadedFile = null
  }
  if (!item.downloadedFiles || typeof item.downloadedFiles !== 'object' || Array.isArray(item.downloadedFiles)) item.downloadedFiles = {}
  return item.downloadedFiles
}
// Estado de entrega ya guardado para una calidad ({ video: [], cover: [] }).
// El formato viejo (plano, de un solo archivo) se ignora: era de la 240p.
function getVariantSent(item, label) {
  const sub = item?.alreadySent && typeof item.alreadySent === 'object' && !Array.isArray(item.alreadySent)
    ? item.alreadySent[label]
    : null
  if (!sub || typeof sub !== 'object' || Array.isArray(sub)) return { video: [], cover: [] }
  return {
    video: Array.isArray(sub.video) ? sub.video : [],
    cover: Array.isArray(sub.cover) ? sub.cover : [],
  }
}
function deleteDownloadedFiles(item) {
  const files = item ? getDownloadedFiles(item) : {}
  for (const path of Object.values(files)) { try { if (path) unlinkSync(path) } catch {} }
  if (item) item.downloadedFiles = {}
}

// Descarga una calidad con AniDL y la renombra con su etiqueta.
async function downloadAutoDlVariant({ setup, ep, episodeId, variant, onProgress }) {
  const options = buildAutoDlOptions(ep, variant.quality)
  const argv = buildCommand(setup.executable, episodeId, options)
  console.log(`[Crunchy-automatic] Descargando ${ep.series || ''} Ep ${ep.epNum ?? ''} (${episodeId}, ${variant.label}, audio ${options.dubLanguage || ''})...`)
  const runner = globalThis.__crAutoDlRunner || runAniDLDownload
  const result = await runner({
    executable: setup.executable,
    argv,
    workDir: setup.workDir,
    outputDir: setup.outputDir,
    timeoutMs: (setup.timeoutSeconds || 10800) * 1000,
    onProgress,
  })
  if (!result?.videos?.length) throw new Error(`AniDL no generó ningún video (${variant.label}).`)
  // Esta configuración solicita un idioma/calidad; normalmente AniDL produce un
  // único video. Si devuelve extras, el episodio conserva la primera salida.
  const filePath = result.videos[0]
  const newName = buildAutoDlFileName(ep, extname(filePath), variant.label)
  let renamedPath = join(dirname(filePath), newName)
  if (renamedPath !== filePath) {
    let n = 2
    while (existsSync(renamedPath)) {
      renamedPath = join(dirname(filePath), newName.replace(/(\.[^.]+)$/, ` (${n})$1`))
      n++
    }
    try { renameSync(filePath, renamedPath) } catch { renamedPath = filePath }
  }
  return renamedPath
}

// Recomprime una variante ya descargada a 360p con dw4-compress.js
// (la misma compresión de /dw4: 360p, CRF 26, marca By:CID).
async function compressAutoDlVariant({ sourcePath, ep, onProgress }) {
  const outPath = join(dirname(sourcePath), `${basename(sourcePath, extname(sourcePath))}-360p-tmp${extname(sourcePath) || '.mp4'}`)
  const doCompress = globalThis.__crAutoDlCompressDw4 || compressDw4
  console.log(`[Crunchy-automatic] Recomprimiendo a 360p ${ep.series || ''} Ep ${ep.epNum ?? ''}...`)
  const result = await doCompress(sourcePath, outPath, {
    label: 'DW4-360p',
    onProgress: onProgress ? () => { try { onProgress({ stage: 'Comprimiendo a 360p' }) } catch {} } : undefined,
  })
  const produced = result?.filePath || outPath
  if (!existsSync(produced)) throw new Error('La compresión a 360p no generó archivo.')
  const newName = buildAutoDlFileName(ep, extname(produced), '360p')
  let renamedPath = join(dirname(produced), newName)
  if (renamedPath !== produced) {
    let n = 2
    while (existsSync(renamedPath)) {
      renamedPath = join(dirname(produced), newName.replace(/(\.[^.]+)$/, ` (${n})$1`))
      n++
    }
    try { renameSync(produced, renamedPath) } catch { renamedPath = produced }
  }
  return renamedPath
}

// Texto del mensaje de estado de /cr -test: cabecera fija + fase actual.
// El progreso de AniDL trae { stage, percent, completedParts, totalParts,
// speedText }; la compresión solo trae el stage; la subida trae stage
// 'uploading' con la variante.
// Segunda línea del tablero según la fase (compartida por /cr -test y el worker).
function formatDownloadPhase(progress) {
  if (!progress) return 'Esto tarda unos minutos.'
  const stage = progress.stage || ''
  if (stage === 'uploading') return `📤 Subiendo ${progress.variant || ''}…`
  if (stage === 'Comprimiendo a 360p' || stage === 'compressing') return '🔄 Recomprimiendo a 360p…'
  if (stage === 'muxing') return '🔧 Uniendo audio y video…'
  if (stage === 'mp4-sync') return '🔧 Verificando el archivo…'
  const pct = typeof progress.percent === 'number' ? ` ${Math.round(progress.percent)}%` : ''
  const parts = progress.completedParts != null && progress.totalParts
    ? ` (${progress.completedParts}/${progress.totalParts} partes)` : ''
  const speed = progress.speedText ? ` · ${progress.speedText}` : ''
  return `📥 Descargando 720p…${pct}${parts}${speed}`
}

function formatTestStatus(ep, progress) {
  const head = `⏳ Probando descarga de *${ep.series || ep.id}* Ep ${ep.epNum ?? ''} (${ep.id})`
  return `${head}\n${formatDownloadPhase(progress)}`
}

// Tablero del worker en el grupo central (no es una prueba).
function formatAutoDlStatus(ep, progress) {
  const head = `⏳ Descargando *${ep.series || ep.id}* Ep ${ep.epNum ?? ''} (${ep.id})`
  return `${head}\n${formatDownloadPhase(progress)}`
}

// (cola) y el comando de prueba `cr -test`. Lanza si algo falla; los errores
// de setup/disco llevan `code` para no gastar intentos en la cola.
async function downloadAndSendEpisode({ ep, episodeId, targetJids, caption, onProgress, item = null }) {
  const setup = resolveAniDLSetup()
  if (!setup.ready || !setup.workDir || !setup.outputDir || !setup.executable) {
    const err = new Error('AniDL no está listo en este servidor.')
    err.code = 'NOT_READY'
    throw err
  }

  let lowDisk = false
  try {
    const disk = statfsSync(setup.outputDir)
    lowDisk = disk.bfree * disk.bsize < MIN_FREE_BYTES
    if (lowDisk) console.warn(`[Crunchy-automatic] Disco bajo (${fmtBytes(disk.bfree * disk.bsize)} libres); pausando descargas.`)
  } catch {}
  if (lowDisk) {
    const err = new Error('Disco bajo (menos de 2 GB libres).')
    err.code = 'LOW_DISK'
    throw err
  }

  const downloadedFiles = getDownloadedFiles(item)
  const producedPaths = []
  const ensureVariant = async (variant) => {
    const existing = downloadedFiles[variant.label]
    if (existing && existsSync(existing)) return existing
    let produced
    if (variant.from) {
      const sourceVariant = AUTO_DL_VARIANTS.find(v => v.label === variant.from)
      const sourcePath = await ensureVariant(sourceVariant)
      produced = await compressAutoDlVariant({ sourcePath, ep, onProgress })
    } else {
      produced = await downloadAutoDlVariant({ setup, ep, episodeId, variant, onProgress })
    }
    downloadedFiles[variant.label] = produced
    producedPaths.push(produced)
    if (item) saveQueue()
    return produced
  }
  // Las 2 variantes en orden: 720p descargada, 360p recomprimida
  // desde la 720p. Un reintento reutiliza las que ya existen.
  const variantPaths = []
  for (const variant of AUTO_DL_VARIANTS) {
    variantPaths.push({ variant, path: await ensureVariant(variant) })
  }
  const maxBytes = (setup.maxMb || 1950) * 1024 * 1024
  const coverImage = await getCoverImage(ep)
  const fileNames = []
  let sentJids = []
  try {
    for (let index = 0; index < variantPaths.length; index++) {
      const { variant, path: renamedPath } = variantPaths[index]
      fileNames.push(basename(renamedPath))
      // Miniatura del propio video (primer fotograma con ffmpeg); si falla,
      // el video se envía igual y WhatsApp genera la miniatura solo.
      let videoThumbnail = null
      try {
        const createThumb = globalThis.__crAutoDlCreateThumbnail || jpegThumbnail.createJpegThumbnail
        videoThumbnail = await createThumb(renamedPath)
      } catch {}
      let sendResult
      try {
        // Fase de subida: el envío por WhatsApp no reporta progreso, así
        // que se anuncia la fase (el /cr -test la muestra en su mensaje).
        try { onProgress?.({ stage: 'uploading', stageLabel: `Subiendo ${variant.label}`, variant: variant.label }) } catch {}
        sendResult = await sendVideoToTargets(
          renamedPath, caption, targetJids, maxBytes,
          index === 0 ? coverImage : null,
          videoThumbnail,
          getVariantSent(item, variant.label),
          delivered => {
            if (item) {
              if (!item.alreadySent || typeof item.alreadySent !== 'object' || Array.isArray(item.alreadySent)) item.alreadySent = {}
              item.alreadySent[variant.label] = delivered
              saveQueue()
            }
          },
          variant.asDocument === true,
        )
      } catch (err) {
        console.error(`[Crunchy-automatic] Error enviando ${renamedPath}: ${err.message}`)
        const sendError = err instanceof Error ? err : new Error(String(err))
        if (item?.alreadySent) sendError.crAutoDlAlreadySent = { ...item.alreadySent }
        throw sendError
      }
      sentJids = sendResult.sentJids || []
      if (sendResult.failedJids?.length || sendResult.failedCoverJids?.length || sendResult.skipped || sendResult.sent === 0) {
        const failureDetails = [
          sendResult.failedJids?.length ? `faltó enviar a ${sendResult.failedJids.length} grupo(s)` : '',
          sendResult.failedCoverJids?.length ? `falló la portada en ${sendResult.failedCoverJids.length} grupo(s)` : '',
        ].filter(Boolean).join('; ')
        const err = new Error(sendResult.skipped
          ? 'El video supera el tamaño máximo permitido por WhatsApp.'
          : `Entrega parcial (${variant.label}): ${failureDetails || `faltó enviar a ${targetJids.length} grupo(s)`}.`)
        err.code = sendResult.skipped ? 'FILE_TOO_LARGE' : 'PARTIAL_DELIVERY'
        err.crAutoDlAlreadySent = {
          ...(item?.alreadySent || {}),
          [variant.label]: {
            video: [...sentJids],
            cover: [...getVariantSent(item, variant.label).cover],
          },
        }
        throw err
      }
    }
  } finally {
    // Sin item (prueba manual): borrar lo que se produjo en este intento.
    if (!item) {
      for (const path of producedPaths) { try { unlinkSync(path) } catch {} }
    }
  }
  console.log(`[Crunchy-automatic] Entrega completa ${episodeId} a ${sentJids.length} grupo(s).`)
  return { fileNames, fileName: fileNames[0] || '', sentJids }
}

async function processAutoDlQueueOnce() {
  if (runtime.running) return { processed: false, reason: 'running' }
  const queue = loadQueue()
  if (!queue.length) return { processed: false, reason: 'empty' }
  // Solo los grupos donde se activó con `cr -on` reciben las descargas.
  const targetJids = getAutoDlTargets(loadCfg())
  if (!targetJids.length) return { processed: false, reason: 'no_targets' }

  const item = queue[0]
  runtime.running = true
  const startedAt = Date.now()
  runtime.current = { episodeId: item.episodeId, series: item.episode?.series || '', epNum: item.episode?.epNum, seasonNumber: item.episode?.seasonNumber, startedAt, progress: null, queued: true }
  // Tablero de progreso en el grupo central: se edita con cada fase y se
  // borra al terminar (los archivos son la confirmación). Solo el central.
  const centralJid = targetJids[0]
  let boardKey = null
  let lastBoardText = ''
  let lastBoardEditAt = 0
  let lastBoardStage = null
  const editBoard = async (text, force = false) => {
    if (!boardKey || text === lastBoardText) return
    if (!force && Date.now() - lastBoardEditAt < 4000) return
    lastBoardText = text
    lastBoardEditAt = Date.now()
    try { await withLiveSocket(live => live.sendMessage(centralJid, { text, edit: boardKey })) } catch {}
  }
  const removeBoard = async () => {
    if (!boardKey) return
    const key = boardKey
    boardKey = null
    try { await withLiveSocket(live => live.sendMessage(centralJid, { delete: key })) } catch {}
  }
  try {
    const boardMsg = await withLiveSocket(live => live.sendMessage(centralJid, { text: formatAutoDlStatus(item.episode, null) }))
    boardKey = boardMsg?.key || null
    lastBoardText = formatAutoDlStatus(item.episode, null)
  } catch {}
  try {
    const result = await downloadAndSendEpisode({
      ep: item.episode,
      episodeId: item.episodeId,
      targetJids,
      item,
      onProgress: (progress) => {
        runtime.current.progress = progress
        // Cambio de fase: editar de inmediato; % dentro de la fase: cada 4 s.
        const stageChanged = progress?.stage !== lastBoardStage
        lastBoardStage = progress?.stage
        void editBoard(formatAutoDlStatus(item.episode, progress), stageChanged)
      },
    })
    queue.shift()
    deleteDownloadedFiles(item)
    clearAutoDlCooldown(item.episodeId)
    recordAutoDlSuccess(item.episode, result.sentJids?.length || targetJids.length, Date.now() - startedAt)
    saveQueue()
    return { processed: true, episodeId: item.episodeId }
  } catch (err) {
    if (err?.crAutoDlAlreadySent) item.alreadySent = err.crAutoDlAlreadySent
    // Setup/disco: transitorio, no gasta intentos.
    if (err?.code === 'LOW_DISK' || err?.code === 'NOT_READY') {
      return { processed: false, reason: err.code === 'LOW_DISK' ? 'low_disk' : 'anidl_not_ready' }
    }
    item.attempts = (item.attempts || 0) + 1
    item.lastError = String(err?.message || err).slice(0, 300)
    runtime.lastError = item.lastError
    runtime.lastErrorAt = Date.now()
    recordAutoDlError(item.episode, err)
    console.error(`[Crunchy-automatic] Falló ${item.episodeId} (intento ${item.attempts}/${MAX_ATTEMPTS}): ${item.lastError}`)
    if (item.attempts >= MAX_ATTEMPTS) {
      queue.shift()
      setAutoDlCooldown(item.episodeId, err)
      forgetAutoDlSeen(item.episodeId)
      deleteDownloadedFiles(item)
      console.warn(`[Crunchy-automatic] Descartado ${item.episodeId} tras ${MAX_ATTEMPTS} intentos.`)
      // Aviso de error: solo al grupo central; los demás quedan limpios.
      // Un mismo error no se vuelve a avisar en 1 h (ej: token caído).
      const noticeKey = item.lastError || ''
      if (noticeKey !== runtime.lastErrorNotice || Date.now() - (runtime.lastErrorNoticeAt || 0) >= 3600_000) {
        runtime.lastErrorNotice = noticeKey
        runtime.lastErrorNoticeAt = Date.now()
        const ep = item.episode || {}
        const epLabel = `Episodio ${ep.epNum ?? ''}${ep.seasonNumber > 1 ? ` (T${ep.seasonNumber})` : ''}`
        void notifyCentralError(`❌ *Error en Crunchy-automatic*\n\n📺 *${ep.series || 'Sin título'}* — ${epLabel}\n💬 ${String(item.lastError || '').slice(0, 300)}\n🗑 Descartado tras ${MAX_ATTEMPTS} intentos.`)
      }
    }
    saveQueue()
    return { processed: false, reason: 'error', error: item.lastError }
  } finally {
    await removeBoard()
    runtime.running = false
    runtime.current = null
  }
}

function startAutoDlWorker() {
  if (runtime.started) return
  runtime.started = true
  const scheduleWorker = (delay = WORKER_INTERVAL_MS) => {
    if (!runtime.started || runtime.running || runtime.timer) return
    runtime.timer = setTimeout(async () => {
      runtime.timer = null
      try { await processAutoDlQueueOnce() } catch (err) {
        console.error(`[Crunchy-automatic] Worker: ${err?.message || err}`)
      } finally {
        scheduleWorker(WORKER_INTERVAL_MS)
      }
    }, delay)
    runtime.timer.unref?.()
  }
  scheduleWorker()
  if (!runtime.watchdogTimer) {
    runtime.watchdogTimer = setInterval(() => {
      if (!runtime.started) return
      if (!runtime.timer && !runtime.running) {
        console.warn('[Crunchy-automatic] Watchdog: restaurando el temporizador de cola.')
        scheduleWorker(1_000)
      }
    }, WATCHDOG_INTERVAL_MS)
    runtime.watchdogTimer.unref?.()
  }
}

// Crunchyroll-notify comparte sus episodios recién detectados con esta cola.
globalThis.__crAutoDlEnqueue = enqueueAutoDl
globalThis.__crAutoDlIsEnabled = () => {
  const cfg = loadCfg()
  return cfg.autoDl !== false && getAutoDlTargets(cfg).length > 0
}

function normalizeGroupJid(jid) {
  if (typeof jid !== 'string') return ''
  const clean = jid.trim().replace(/:\d+(?=@g\.us$)/, '')
  return clean.endsWith('@g.us') ? clean : ''
}

// ID de grupo pasado a mano: acepta `12036...@g.us` o solo los dígitos.
// Un @lid o @s.whatsapp.net es un usuario, no un grupo: se rechaza.
function parseGroupArg(raw) {
  if (typeof raw !== 'string') return ''
  const clean = raw.trim()
  if (!clean) return ''
  if (/^\d+$/.test(clean)) return normalizeGroupJid(`${clean}@g.us`)
  return normalizeGroupJid(clean)
}

function getCurrentGroupJid(m) {
  return [m?.chat, m?.key?.remoteJid, m?.msg?.key?.remoteJid]
    .map(normalizeGroupJid)
    .find(Boolean) || ''
}

function normalizeGroupList(jids) {
  return [...new Set((Array.isArray(jids) ? jids : []).map(normalizeGroupJid).filter(Boolean))]
}

function getAutoDlTargets(cfg) {
  // El primer grupo agregado es el central y recibe el episodio primero.
  return normalizeGroupList(cfg.autoDlJids)
}

function formatAgo(timestamp) {
  const ms = Date.now() - Number(timestamp || 0)
  if (!timestamp || !Number.isFinite(ms) || ms < 0) return '—'
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return 'hace menos de 1m'
  if (minutes < 60) return `hace ${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `hace ${hours}h ${minutes % 60}m`
  return `hace ${Math.floor(hours / 24)}d ${hours % 24}h`
}
function formatDuration(ms) {
  const seconds = Math.max(0, Math.floor(Number(ms || 0) / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return minutes < 60 ? `${minutes}m ${String(rest).padStart(2, '0')}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}
function formatPollInterval(ms) {
  const seconds = Math.max(1, Math.round(Number(ms || 0) / 1000))
  return seconds % 60 === 0 ? `${seconds / 60} min (${seconds}s)` : `${seconds}s`
}
function formatEpisodeSummary(ep) {
  if (!ep) return 'Sin episodios registrados'
  const sourceTitle = String(ep.series || ep.title || 'Sin título')
  const parsed = parseSeasonText(sourceTitle)
  const title = ep.series ? resolveSeason(ep).title : (parsed?.cleaned || sourceTitle)
  const season = Number(ep.seasonNumber ?? ep.season) || parsed?.number || 1
  const number = ep.epNum ?? ep.episode ?? '?'
  return `${title}${season > 1 ? ` T${season}` : ''} Ep ${number}`
}
function getAniDLSessionLabel() {
  try {
    const setup = resolveAniDLSetup()
    const candidates = [
      setup.workDir && join(setup.workDir, 'config', 'cr_token.yml'),
      setup.workDir && join(dirname(setup.workDir), 'config', 'cr_token.yml'),
      process.env.ANIDL_DIR && join(process.env.ANIDL_DIR, 'config', 'cr_token.yml'),
      process.env.ZERO_TWO_ANIDL_DIR && join(process.env.ZERO_TWO_ANIDL_DIR, 'config', 'cr_token.yml'),
      join(homedir(), 'anidl', 'config', 'cr_token.yml'),
    ].filter(Boolean)
    const tokenFound = candidates.some(file => {
      try { return existsSync(file) && /^\s*refresh_token\s*:\s*['"]?\S+/m.test(readFileSync(file, 'utf-8')) } catch { return false }
    })
    if (!setup.ready) return '⚠️ AniDL no está listo'
    return tokenFound ? '✅ Credencial presente (vigencia se valida al descargar)' : '⚠️ No se detectó refresh token'
  } catch { return '⚠️ No se pudo comprobar AniDL' }
}
async function getGroupDisplayName(conn, jid) {
  const cached = conn?.chats?.[jid]?.subject || conn?.chats?.[jid]?.metadata?.subject
  if (cached) return String(cached).replace(/[\r\n]+/g, ' ').trim()
  if (typeof conn?.groupMetadata === 'function') {
    try {
      const metadata = await conn.groupMetadata(jid)
      if (metadata?.subject) return String(metadata.subject).replace(/[\r\n]+/g, ' ').trim()
    } catch {}
  }
  return 'Nombre no disponible'
}
async function buildAutoDlStatus(m, conn) {
  const cfg = loadCfg()
  const queue = loadQueue()
  const groups = getAutoDlTargets(cfg)
  const central = groups[0] || ''
  const groupJid = getCurrentGroupJid(m)
  const stats = loadDeliveryStats()
  const cooldowns = getAutoDlCooldowns()
  const latestDetected = runtime.lastDetected
    ? { ...runtime.lastDetected.episode, at: runtime.lastDetected.at }
    : stats.lastDetected
  const active = runtime.started && cfg.autoDl !== false && groups.length > 0
  const notifierActive = cfg.cronDisabled !== true
  const statusText = !active
    ? (runtime.started ? '⏸️ Pausado / sin grupos activos' : '🔴 Inactivo')
    : !notifierActive ? '⚠️ Esperando: cron de Crunchyroll-notify detenido'
    : runtime.current ? '✅ Activo (descargando)' : '✅ Activo (en espera)'
  const recent = stats.deliveries.filter(item => Date.now() - Number(item.at) <= 24 * 60 * 60_000)
  const durations = stats.deliveries.slice(-20).map(item => Number(item.durationMs)).filter(Number.isFinite)
  const average = durations.length ? durations.reduce((sum, value) => sum + value, 0) / durations.length : null
  const latestSent = stats.lastSent
  const latestError = stats.lastError
  const pendingCount = Math.max(0, queue.length - (runtime.current?.queued ? 1 : 0))
  const targetQueued = groupJid && groups.includes(groupJid) ? pendingCount : 0
  const sessionLabel = getAniDLSessionLabel()

  const lines = [
    `📡 *Estado Crunchy-automatic ${active && notifierActive ? '🟢' : cfg.autoDl === false ? '🟠' : '🔴'}*`,
    '',
    '*⚙️ SONDEO CENTRAL*',
    `• *Estado:* ${statusText}`,
    '• *Fuente:* Sondeo compartido de Crunchyroll-notify',
    `• *Intervalo:* \`${formatPollInterval(getCronIntervalMs())}\` │ *Watchdog de cola:* ${runtime.watchdogTimer ? '✅' : '❌'}`,
    `• *Último episodio detectado:* ${latestDetected ? `${formatEpisodeSummary(latestDetected)} · ${formatAgo(latestDetected.at)}` : '—'}`,
    '',
    '*📦 COLA Y PROCESO*',
    `• *Procesando:* ${runtime.current ? `🟢 Sí · ${formatEpisodeSummary(runtime.current)}` : '⚪ No'}`,
    `• *Cola global:* *${pendingCount}* pendiente(s) │ *Este chat:* *${targetQueued}*`,
    `• *Fallos en enfriamiento (${formatDuration(FAILURE_COOLDOWN_MS)}):* *${Object.keys(cooldowns).length}*`,
    `• *Base Envios:* *${(loadAutoDlSeen() || []).length}* episodios recientes detectados`,
    '',
    '*📊 ENVÍOS*',
    `• *Últimas 24h:* *${recent.length}* │ *Total:* *${stats.total}*`,
    `• *Último envío:* ${latestSent ? `${formatEpisodeSummary(latestSent)} · ${formatAgo(latestSent.at)} (${latestSent.groupCount} grupo(s))` : '—'}`,
    `• *Tiempo promedio:* ${average === null ? '—' : formatDuration(average)}`,
    `• *Último fallo:* ${latestError ? `${latestError.message} · ${formatAgo(latestError.at)}` : '—'}`,
    `• *Sesión Crunchyroll (AniDL):* ${sessionLabel}`,
    '',
    '*💬 ESTE CHAT*',
    `• *Rol:* ${groupJid ? (groupJid === central ? '*🎯 Receptor central*' : groups.includes(groupJid) ? '*📨 Receptor*' : '*⚪ No activado*') : '*Consulta privada*'}`,
    `• *ID:* \`${groupJid || m.chat}\``,
    '',
    `🎯 *Grupos activos (${groups.length}):*`,
  ]
  if (!groups.length) lines.push('_Ninguno. Activa un grupo con /cr -on._')
  for (const [index, jid] of groups.entries()) {
    const name = await getGroupDisplayName(conn, jid)
    lines.push(`${index + 1}. ${index === 0 ? '🎯' : '📨'} *${name}*`)
    lines.push(`   ID: \`${jid}\``)
  }
  return lines.join('\n')
}

async function handler(m, { conn, command, args, isOwner }) {
  if (command !== 'crdl' && command !== 'cr') return
  if (!isOwner) return conn.sendMessage(m.chat, { text: '⛔ Solo el dueño.' }, { quoted: m })
  runtime.connection = conn

  const sub = String(args[0] || '').trim().toLowerCase()
  const action = sub.replace(/^-/, '')
  const groupJid = getCurrentGroupJid(m)

  // Prueba manual: `cr -test [ID]` — descarga el último episodio (o el ID
  // que le pases, buscado entre los últimos 50) y lo envía a este chat,
  // con el mismo renombre del worker. Sirve para ver si AniDL descarga.
  if (action === 'test') {
    if (runtime.running) {
      return conn.sendMessage(m.chat, { text: '⏳ Ya hay una descarga en curso (worker). Espera a que termine y prueba de nuevo.' }, { quoted: m })
    }
    if (global.anidlRuntime?.activeJob) {
      return conn.sendMessage(m.chat, { text: '⏳ AniDL está ocupado con otra descarga. Espera a que termine y prueba de nuevo.' }, { quoted: m })
    }
    const rawId = String(args[1] || '').replace(/[`'"]/g, '').trim()
    let ep = null
    try {
      const fetchLatest = globalThis.__crAutoDlGetLatest || getLatestEpisodes
      if (rawId) {
        const list = await fetchLatest(50)
        ep = list.find((e) => String(e.id).toLowerCase() === rawId.toLowerCase()) || null
        if (!ep) {
          return conn.sendMessage(m.chat, { text: `❌ No encontré \`${rawId}\` entre los últimos 50 episodios.\nCopia el ID de *crlist* (ej: *.cr -test GE00389708JAJP*).` }, { quoted: m })
        }
      } else {
        const list = await fetchLatest(1)
        ep = list[0] || null
        if (!ep) return conn.sendMessage(m.chat, { text: '❌ No encontré episodios recientes en Crunchyroll.' }, { quoted: m })
      }
    } catch (err) {
      return conn.sendMessage(m.chat, { text: `❌ No pude consultar Crunchyroll: ${String(err?.message || err).slice(0, 200)}` }, { quoted: m })
    }

    // /cr -test limpio: los dos archivos van sin caption (solo el nombre).
    // El mensaje ⏳ es el tablero del proceso: se edita con cada fase
    // (descarga, recompresión, subida); al final se borra si todo salió
    // bien, o se edita con el error si falla. Sin texto ✅.
    const initialStatus = `⏳ Probando descarga de *${ep.series || ep.id}* Ep ${ep.epNum ?? ''} (${ep.id})…\nEsto tarda unos minutos.`
    const statusMsg = await conn.sendMessage(m.chat, { text: initialStatus }, { quoted: m })
    const statusKey = statusMsg?.key || null
    let lastStatusText = initialStatus
    let lastEditAt = 0
    let lastStage = null
    const editStatus = async (text, force = false) => {
      if (!statusKey || text === lastStatusText) return
      if (!force && Date.now() - lastEditAt < 4000) return
      lastStatusText = text
      lastEditAt = Date.now()
      try { await conn.sendMessage(m.chat, { text, edit: statusKey }) } catch {}
    }
    // Error: intenta editar el tablero con el fallo; si no se puede, manda mensaje nuevo.
    const finishStatus = async (text) => {
      if (statusKey) {
        try { await conn.sendMessage(m.chat, { text, edit: statusKey }); return } catch {}
      }
      await conn.sendMessage(m.chat, { text }, { quoted: m })
    }

    runtime.running = true
    runtime.current = { episodeId: ep.id, series: ep.series || '', epNum: ep.epNum, seasonNumber: ep.seasonNumber, startedAt: Date.now(), progress: null }
    global.anidlRuntime ??= { activeJob: null }
    const testJob = { target: { id: ep.id }, startedAt: Date.now(), chat: m.chat, sender: m.sender }
    global.anidlRuntime.activeJob = testJob
    try {
      await downloadAndSendEpisode({
        ep,
        episodeId: ep.id,
        targetJids: [m.chat],
        onProgress: (progress) => {
          runtime.current.progress = progress
          // Cambio de fase: editar de inmediato; % dentro de la fase: cada 4 s.
          const stageChanged = progress?.stage !== lastStage
          lastStage = progress?.stage
          editStatus(formatTestStatus(ep, progress), stageChanged)
        },
      })
      // Sin texto ✅: los archivos son la confirmación; se borra el tablero.
      if (statusKey) await conn.sendMessage(m.chat, { delete: statusKey }).catch(() => {})
      return
    } catch (err) {
      const msg = String(err?.message || err).slice(0, 300)
      const tokenHint = /token|401|40016|outdated|auth/i.test(msg)
        ? '\n\n💡 Puede ser el token de Crunchyroll: hay que re-hacer el login de AniDL.'
        : ''
      await finishStatus(`❌ *Falló la prueba:*\n${msg}${tokenHint}`)
      return
    } finally {
      if (global.anidlRuntime?.activeJob === testJob) global.anidlRuntime.activeJob = null
      runtime.running = false
      runtime.current = null
    }
  }

  if (action === 'on' || action === 'off') {
    const cfg = loadCfg()
    // Añadir por ID: `/cr -on 12036...@g.us` o solo los dígitos. Sin ID,
    // es el grupo actual. Un @lid es un usuario, no un grupo.
    const argJid = parseGroupArg(args[1])
    if (args[1] && !argJid) {
      return conn.sendMessage(m.chat, { text: `❌ Ese ID no es un grupo válido.\n\nUsa el ID del grupo: *120363240729608322@g.us* o solo los números *120363240729608322*.\nUn @lid es un usuario, no un grupo.` }, { quoted: m })
    }
    const targetJid = argJid || groupJid
    if (targetJid) {
      cfg.autoDlJids = normalizeGroupList(cfg.autoDlJids)
      // Activación independiente: solo modifica los destinos de descargas.
      // La lista targetJids pertenece exclusivamente a crunchyroll-notify.
      if (action === 'on') {
        if (!cfg.autoDlJids.includes(targetJid)) cfg.autoDlJids.push(targetJid)
      } else {
        cfg.autoDlJids = cfg.autoDlJids.filter(j => j !== targetJid)
      }
      saveCfg(cfg)
      const central = getAutoDlTargets(cfg)[0]
      const isCurrent = targetJid === groupJid
      const targetName = await getGroupDisplayName(conn, targetJid)
      const targetLabel = targetName && targetName !== 'Nombre no disponible'
        ? `*${targetName}* (\`${targetJid}\`)`
        : `\`${targetJid}\``
      const where = isCurrent ? 'en este grupo' : `para el grupo ${targetLabel}`
      return conn.sendMessage(m.chat, {
        text: action === 'on'
          ? `📥 Auto-descarga ${where}: *ON ✅*\n\n${central === targetJid ? 'Este es el grupo central; aquí se publica primero cada episodio.' : `Grupo central: ${central || 'ninguno'}. Después se distribuye a los demás grupos.`}\n\nLa detección usa el sondeo compartido de Crunchyroll-notify. El cron de ese notifier debe estar activo; sus avisos y destinos siguen configurándose aparte.`
          : `📥 Auto-descarga ${where}: *OFF ⏸️*\n\nEl grupo se quitó de la lista de auto-descarga; la configuración del notifier no se modificó.${central ? `\nGrupo central actual: ${central}` : ''}`,
      }, { quoted: m })
    }
    if (command === 'cr') {
      return conn.sendMessage(m.chat, { text: '⛔ Usa *.cr -on* o *.cr -off* dentro del grupo que quieras agregar o quitar, o pasa su ID: *.cr -on 120363240729608322@g.us*.' }, { quoted: m })
    }
    cfg.autoDl = action === 'on'
    saveCfg(cfg)
    return conn.sendMessage(m.chat, { text: `📥 Auto-descarga global: *${cfg.autoDl ? 'ON ✅' : 'OFF ⏸️'}*` }, { quoted: m })
  }
  if (command === 'crdl' && action === 'clear') {
    const queue = loadQueue()
    const n = queue.length
    for (const item of queue) deleteDownloadedFiles(item)
    runtime.queue = []
    saveQueue()
    return conn.sendMessage(m.chat, { text: `🗑 Cola de auto-descarga vaciada (${n} episodio(s) descartados).` }, { quoted: m })
  }
  if (sub && !(action === 'dl' && command === 'cr')) {
    return conn.sendMessage(m.chat, { text: '💡 Comandos: *.cr -dl* (estado y grupos), *.cr -on [ID del grupo]*, *.cr -off [ID del grupo]*, *.cr -test [ID]*.' }, { quoted: m })
  }

  const status = await buildAutoDlStatus(m, conn)
  return conn.sendMessage(m.chat, { text: status }, { quoted: m })
}

handler.help = ['cr -dl', 'cr -on', 'cr -off', 'cr -test [id]', 'crdl [on|off|clear|test [id]]']
handler.tags = ['anime']
handler.command = /^(crdl|cr)$/i

// Exportados para pruebas locales (el cargador solo usa el default).
export { enqueueAutoDl, processAutoDlQueueOnce, loadQueue, buildAutoDlFileName, parseSeasonText, resolveSeason, getCoverImage, buildAutoDlOptions, AUTO_DL_VARIANTS, downloadAndSendEpisode, formatTestStatus, formatAutoDlStatus }

if (!IS_TEST_CONTEXT) startAutoDlWorker()

export default handler
