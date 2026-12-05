// Crunchy-automatic.js — Auto-descarga de episodios nuevos de Crunchyroll.
//
// Este plugin sondea episodios nuevos por su cuenta, los encola, los descarga
// con AniDL, renombra con el romaji de AniList y distribuye solo a sus grupos
// de auto-descarga. No envía avisos ni modifica los destinos del notifier.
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
import { getLatestEpisodes } from './crunchyroll-notify.js'
import jpegThumbnail from '../../../src/rikka-support/libraries/jpeg-thumbnail.cjs'
import axios from 'axios'
import https from 'https'

const __dirname = dirname(fileURLToPath(import.meta.url))
const IS_TEST_CONTEXT = Boolean(process.env.NODE_TEST_CONTEXT)
const TMP_DIR = join(__dirname, '../../../tmp/cr-notify')
const CFG_PATH = join(TMP_DIR, 'crunchyroll-cfg.json')
const QUEUE_PATH = join(TMP_DIR, 'crunchyroll-autodl.json')
const SEEN_PATH = join(TMP_DIR, 'crunchyroll-autodl-seen.json')
const STATS_PATH = join(TMP_DIR, 'crunchyroll-autodl-stats.json')
const FAILED_PATH = join(TMP_DIR, 'crunchyroll-autodl-failed.json')

const WORKER_INTERVAL_MS = 20_000
const AUTO_DL_POLL_MS = Math.max(60_000, Number(process.env.CR_AUTODL_INTERVAL_MS) || 5 * 60_000)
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
  timer: null, pollTimer: null, watchdogTimer: null,
  pollRunning: false, started: false, lastDetected: null, connection: null,
}
runtime.watchdogTimer ??= null
runtime.lastDetected ??= null
runtime.lastErrorAt ??= 0
runtime.lastPollAt ??= 0
runtime.lastPollSuccessAt ??= 0
runtime.lastPollError ??= null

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
  const detected = { title: String(ep?.series || 'Sin título'), episode: ep?.epNum ?? '', season: ep?.seasonNumber ?? null, at: Date.now() }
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

async function pollAutoDlEpisodes() {
  if (runtime.pollRunning) return { skipped: 'running' }
  if (!normalizeGroupList(loadCfg().autoDlJids).length) return { skipped: 'no_targets' }
  runtime.pollRunning = true
  try {
    const fetchLatest = globalThis.__crAutoDlGetLatest || getLatestEpisodes
    const episodes = await fetchLatest(50)
    const valid = Array.isArray(episodes) ? episodes.filter(ep => ep?.id) : []
    const currentIds = valid.map(ep => String(ep.id))
    const seen = loadAutoDlSeen()
    runtime.lastPollSuccessAt = Date.now()
    runtime.lastPollError = null
    if (seen === null) {
      // Primer sondeo: establece referencia sin encolar de golpe el catálogo.
      saveAutoDlSeen(currentIds)
      return { seeded: currentIds.length }
    }
    const seenSet = new Set(seen)
    const fresh = valid.filter(ep => !seenSet.has(String(ep.id)))
      .sort((a, b) => (Date.parse(a.airTime || '') || 0) - (Date.parse(b.airTime || '') || 0))
    const accepted = []
    const cooldowns = getAutoDlCooldowns()
    for (const ep of fresh) {
      const episodeId = String(ep.id)
      if (cooldowns[episodeId]) continue
      const added = enqueueAutoDl({ type: 'episode', key: `ep:${ep.id}`, episode: ep })
      if (added || loadQueue().some(item => String(item.episodeId) === episodeId)) accepted.push(episodeId)
    }
    // Si la cola está llena, conservar IDs no aceptados para reintentarlos.
    const acceptedSet = new Set(accepted)
    const nextSeen = [...currentIds.filter(id => seenSet.has(id) || acceptedSet.has(id)), ...seen]
    saveAutoDlSeen(nextSeen)
    return { discovered: fresh.length, queued: accepted.length }
  } catch (err) {
    runtime.lastPollError = String(err?.message || err).slice(0, 300)
    recordAutoDlError(null, err)
    console.error(`[Crunchy-automatic] Error consultando episodios nuevos: ${err?.message || err}`)
    return { error: String(err?.message || err) }
  } finally {
    runtime.lastPollAt = Date.now()
    runtime.pollRunning = false
  }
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
//   01 🇯🇵 Shingeki no Kyojin Sub Español -CR (1080p) [[𝗖𝗜𝗗]].mp4
//   01 T2 🇯🇵 Shingeki no Kyojin Sub Español -CR (1080p) [[𝗖𝗜𝗗]].mp4
//   01 🇲🇽 Shingeki no Kyojin Español Latino 🇲🇽 -CR (1080p) [[𝗖𝗜𝗗]].mp4
//   01 T4 🇲🇽 Shingeki no Kyojin Español Latino 🇲🇽 -CR (1080p) [[𝗖𝗜𝗗]].mp4
//   01 🇪🇸 Shingeki no Kyojin Español Castellano 🇪🇸 -CR (1080p) [[𝗖𝗜𝗗]].mp4
//   01 T3 🇪🇸 Shingeki no Kyojin Español Castellano 🇪🇸 -CR (1080p) [[𝗖𝗜𝗗]].mp4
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

function buildAutoDlFileName(ep, ext = '.mp4') {
  const num = String(ep?.epNum ?? 0).padStart(2, '0')
  const { number: season, title: romaji } = resolveSeason(ep)
  const seasonPart = season !== null && season > 1 ? ` T${season}` : ''
  const audio = AUTO_DL_AUDIO[ep?.audioLocale] || AUTO_DL_AUDIO_FALLBACK[ep?.audioLocale] || { flag: '🌐', label: String(ep?.audioLocale || 'Audio') }
  const cleanExt = String(ext || '.mp4').toLowerCase().startsWith('.') ? String(ext).toLowerCase() : '.mp4'
  return `${num}${seasonPart} ${audio.flag} ${romaji} ${audio.label} -CR (${AUTO_DL_QUALITY_LABEL}) [[𝗖𝗜𝗗]]${cleanExt}`
}

function enqueueAutoDl(notification) {
  if (!notification || notification.type !== 'episode') return false
  const cfg = loadCfg()
  if (cfg.autoDl === false) return false
  const ep = notification.episode
  if (!ep?.id) return false
  if (getAutoDlCooldowns()[String(ep.id)]) return false
  const queue = loadQueue()
  if (queue.some((item) => item.key === notification.key || item.episodeId === ep.id)) return false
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
  console.log(`[Crunchy-automatic] Encolado ${ep.series || ''} Ep ${ep.epNum ?? ''} (${ep.id}) — cola: ${queue.length}.`)
  recordAutoDlDetection(ep)
  return true
}

// Portada del episodio: primero la de AniList y, si no sirve, la imagen
// de Crunchyroll del episodio. Se envía como mensaje de imagen aparte,
// antes del video (no como miniatura). Se cachea por URL en
// tmp/cr-notify/covers/ para no bajarla en cada episodio de la misma serie.
// Nunca lanza: sin portada el video se envía igual, sin imagen.
const COVERS_DIR = join(TMP_DIR, 'covers')
const MAX_COVER_BYTES = 1024 * 1024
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
      if (bytes.length > 0 && bytes.length <= MAX_COVER_BYTES) return bytes
    }
    const doDownload = globalThis.__crAutoDlCoverDownload || downloadCoverBytes
    const res = await doDownload(url)
    if (!res?.data) return null
    const contentType = String(res.contentType || '').toLowerCase()
    const isJpeg = contentType.includes('jpeg') || contentType.includes('jpg') || /\.jpe?g(\?|$)/i.test(url)
    if (!isJpeg) return null
    const bytes = Buffer.from(res.data)
    // JPEG real (FF D8 FF) y tamaño razonable para enviarlo como imagen.
    if (bytes.length < 3 || bytes[0] !== 0xFF || bytes[1] !== 0xD8 || bytes[2] !== 0xFF) return null
    if (bytes.length > MAX_COVER_BYTES) return null
    try { writeFileSync(cached, bytes) } catch {}
    return bytes
  } catch (err) {
    console.warn(`[Crunchy-automatic] No se pudo bajar la portada ${url}: ${err?.message || err}`)
    return null
  }
}
async function getCoverImage(ep) {
  // Crunchyroll primero (la imagen del episodio); AniList como respaldo.
  for (const url of [ep?.image, ep?.coverImage]) {
    const clean = String(url || '').trim()
    if (!clean) continue
    const bytes = await fetchCoverBytes(clean)
    if (bytes) return bytes
  }
  return null
}

async function sendVideoToTargets(filePath, caption, targetJids, maxBytes, coverImage = null, videoThumbnail = null, alreadySent = {}, onDelivered = null) {
  const stat = statSync(filePath)
  const fileName = basename(filePath)
  const ext = extname(fileName).toLowerCase()
  if (stat.size > maxBytes) {
    console.warn(`[Crunchy-automatic] ${fileName} (${fmtBytes(stat.size)}) supera el límite de ${fmtBytes(maxBytes)}; no se envía.`)
    return { sent: 0, skipped: true }
  }
  const mimetype = ext === '.mkv' ? 'video/x-matroska' : ext === '.mp4' ? 'video/mp4' : 'application/octet-stream'
  const inlineVideo = ext === '.mp4' && stat.size <= INLINE_VIDEO_MAX_BYTES
  const hasCover = Buffer.isBuffer(coverImage) && coverImage.length > 0
  const captionField = typeof caption === 'string' && caption.trim() ? { caption } : {}
  const thumb = Buffer.isBuffer(videoThumbnail) && videoThumbnail.length ? { jpegThumbnail: videoThumbnail } : {}
  const recipients = [...new Set(targetJids.filter(Boolean))]
  const prior = Array.isArray(alreadySent) ? { video: alreadySent, cover: [] } : (alreadySent || {})
  const sentJids = [...new Set((prior.video || []).filter(jid => recipients.includes(jid)))]
  const coverSentJids = [...new Set((prior.cover || []).filter(jid => recipients.includes(jid)))]
  const alreadySet = new Set(sentJids)
  const coverAlreadySet = new Set(coverSentJids)
  const failedJids = []
  let centralVideoMessage = null
  const videoPayload = () => inlineVideo
    ? { video: { url: filePath }, mimetype, fileName, ...captionField, ...thumb }
    : { document: { stream: createReadStream(filePath) }, mimetype, fileName, ...captionField, ...thumb }

  for (const [index, jid] of recipients.entries()) {
    if (alreadySet.has(jid)) continue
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
        }
      }

      let message
      if (index > 0 && centralVideoMessage) {
        try {
          message = await withLiveSocket(live => {
            if (typeof live.copyNForward !== 'function') throw new Error('FORWARD_UNAVAILABLE')
            return live.copyNForward(jid, centralVideoMessage, true)
          })
        } catch (forwardError) {
          if (CONNECTION_ERROR_RE.test(forwardError.message)) throw forwardError
          console.warn(`[Crunchy-automatic] Reenvío central no disponible para ${jid}; envío directo: ${forwardError.message}`)
          message = await withLiveSocket(live => live.sendMessage(jid, videoPayload()))
        }
      } else {
        if (index > 0 && !centralVideoMessage) {
          console.warn(`[Crunchy-automatic] No hay mensaje central disponible para ${jid} (reintento parcial); envío directo para completar la entrega.`)
        }
        message = await withLiveSocket(live => live.sendMessage(jid, videoPayload()))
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
  return { sent: sentJids.length, sentJids, failedJids, skipped: false }
}

// Calidad de descarga: por ahora -q 1 (~240p). Para subirla, cambia solo
// este número (0 = máxima, 5 = 1080p) y el nombre del archivo sigue solo.
const AUTO_DL_QUALITY = 1
const AUTO_DL_QUALITY_LABEL = { 0: '1080p', 1: '240p', 2: '360p', 3: '480p', 4: '720p', 5: '1080p' }[AUTO_DL_QUALITY] || '1080p'
// Opciones exactas de AniDL por audio (CID): japonés con hardsub latino,
// latino y castellano sin hardsub; todos en -q 1 y mp4. Los
// subtítulos siguen siendo todos (--dlsubs all, por defecto de la librería).
// Otros audios usan el mismo patrón: su dub, -q 1 y mp4.
const AUTO_DL_OPTIONS = {
  'ja-JP': `mp4 -q ${AUTO_DL_QUALITY} --dubLang jpn --hslang es-419`,
  'es-419': `mp4 -q ${AUTO_DL_QUALITY} --dubLang spa-419`,
  'es-ES': `mp4 -q ${AUTO_DL_QUALITY} --dubLang spa-ES`,
}
function buildAutoDlOptions(ep) {
  const text = AUTO_DL_OPTIONS[ep?.audioLocale]
  if (text) return parseOptions(text)
  const dub = normalizeDubLanguage(ep?.audioLocale || 'ja-JP')
  return parseOptions(`mp4 -q ${AUTO_DL_QUALITY}`, { dubLanguage: dub })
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

  let downloadPaths = item?.downloadedFile && existsSync(item.downloadedFile) ? [item.downloadedFile] : []
  if (!downloadPaths.length) {
    if (item) item.downloadedFile = null
    const options = buildAutoDlOptions(ep)
    const argv = buildCommand(setup.executable, episodeId, options)
    console.log(`[Crunchy-automatic] Descargando ${ep.series || ''} Ep ${ep.epNum ?? ''} (${episodeId}, audio ${options.dubLanguage || ''})...`)
    const runner = globalThis.__crAutoDlRunner || runAniDLDownload
    const result = await runner({
      executable: setup.executable,
      argv,
      workDir: setup.workDir,
      outputDir: setup.outputDir,
      timeoutMs: (setup.timeoutSeconds || 10800) * 1000,
      onProgress,
    })
    if (!result?.videos?.length) throw new Error('AniDL no generó ningún video.')
    // Esta configuración solicita un idioma/calidad; normalmente AniDL produce un
    // único video. Si devuelve extras, el episodio conserva la primera salida.
    const filePath = result.videos[0]
    const newName = buildAutoDlFileName(ep, extname(filePath))
    let renamedPath = join(dirname(filePath), newName)
    if (renamedPath !== filePath) {
      let n = 2
      while (existsSync(renamedPath)) {
        renamedPath = join(dirname(filePath), newName.replace(/(\.[^.]+)$/, ` (${n})$1`))
        n++
      }
      try { renameSync(filePath, renamedPath) } catch { renamedPath = filePath }
    }
    downloadPaths = [renamedPath]
    if (item) {
      item.downloadedFile = renamedPath
      saveQueue()
    }
  }
  const maxBytes = (setup.maxMb || 1950) * 1024 * 1024
  const coverImage = await getCoverImage(ep)
  let sentJids = []
  let fileName = basename(downloadPaths[0])
  for (const renamedPath of downloadPaths) {
    fileName = basename(renamedPath)
    // Miniatura del propio video (primer fotograma con ffmpeg); si falla,
    // el video se envía igual y WhatsApp genera la miniatura solo.
    let videoThumbnail = null
    try {
      const createThumb = globalThis.__crAutoDlCreateThumbnail || jpegThumbnail.createJpegThumbnail
      videoThumbnail = await createThumb(renamedPath)
    } catch {}
    let sendResult
    try {
      sendResult = await sendVideoToTargets(
        renamedPath, caption, targetJids, maxBytes, coverImage, videoThumbnail,
        item?.alreadySent || {},
        delivered => { if (item) { item.alreadySent = delivered; saveQueue() } },
      )
    } catch (err) {
      console.error(`[Crunchy-automatic] Error enviando ${renamedPath}: ${err.message}`)
      const sendError = err instanceof Error ? err : new Error(String(err))
      if (item?.alreadySent) sendError.crAutoDlAlreadySent = { ...item.alreadySent }
      if (!item) { try { unlinkSync(renamedPath) } catch {} }
      throw sendError
    }
    sentJids = sendResult.sentJids || []
    if (sendResult.failedJids?.length || sendResult.skipped || sendResult.sent === 0) {
      const err = new Error(sendResult.skipped
        ? 'El video supera el tamaño máximo permitido por WhatsApp.'
        : `Entrega parcial: faltó enviar a ${sendResult.failedJids?.length || targetJids.length} grupo(s).`)
      err.code = sendResult.skipped ? 'FILE_TOO_LARGE' : 'PARTIAL_DELIVERY'
      err.crAutoDlAlreadySent = { ...(item?.alreadySent || {}), video: [...sentJids] }
      if (!item) { try { unlinkSync(renamedPath) } catch {} }
      throw err
    }
    if (!item) { try { unlinkSync(renamedPath) } catch {} }
  }
  console.log(`[Crunchy-automatic] Entrega completa ${episodeId} a ${sentJids.length} grupo(s).`)
  return { fileName, sentJids }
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
  try {
    const result = await downloadAndSendEpisode({
      ep: item.episode,
      episodeId: item.episodeId,
      targetJids,
      item,
      onProgress: (progress) => { runtime.current.progress = progress },
    })
    queue.shift()
    if (item.downloadedFile) { try { unlinkSync(item.downloadedFile) } catch {} }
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
      if (item.downloadedFile) { try { unlinkSync(item.downloadedFile) } catch {} }
      console.warn(`[Crunchy-automatic] Descartado ${item.episodeId} tras ${MAX_ATTEMPTS} intentos.`)
    }
    saveQueue()
    return { processed: false, reason: 'error', error: item.lastError }
  } finally {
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
  const schedulePoll = (delay = AUTO_DL_POLL_MS) => {
    if (!runtime.started || runtime.pollRunning || runtime.pollTimer) return
    runtime.pollTimer = setTimeout(async () => {
      runtime.pollTimer = null
      try { await pollAutoDlEpisodes() } finally { schedulePoll(AUTO_DL_POLL_MS) }
    }, delay)
    runtime.pollTimer.unref?.()
  }

  scheduleWorker()
  schedulePoll(1_000)
  if (!runtime.watchdogTimer) {
    runtime.watchdogTimer = setInterval(() => {
      if (!runtime.started) return
      if (!runtime.timer && !runtime.running) {
        console.warn('[Crunchy-automatic] Watchdog: restaurando el temporizador de cola.')
        scheduleWorker(1_000)
      }
      if (!runtime.pollTimer && !runtime.pollRunning) {
        console.warn('[Crunchy-automatic] Watchdog: restaurando el temporizador de sondeo.')
        schedulePoll(1_000)
      }
    }, WATCHDOG_INTERVAL_MS)
    runtime.watchdogTimer.unref?.()
  }
}

// Compatibilidad: si crunchyroll-notify detecta un episodio, la cola deduplica
// el evento; el sondeo propio permite seguir funcionando sin destinos de aviso.
globalThis.__crAutoDlEnqueue = enqueueAutoDl

function normalizeGroupJid(jid) {
  if (typeof jid !== 'string') return ''
  const clean = jid.trim().replace(/:\d+(?=@g\.us$)/, '')
  return clean.endsWith('@g.us') ? clean : ''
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
  const statusText = !active
    ? (runtime.started ? '⏸️ Pausado / sin grupos activos' : '🔴 Inactivo')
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
    `📡 *Estado Crunchy-automatic ${active ? '🟢' : cfg.autoDl === false ? '🟠' : '🔴'}*`,
    '',
    '*⚙️ SONDEO CENTRAL*',
    `• *Estado:* ${statusText}`,
    `• *Intervalo:* \`${AUTO_DL_POLL_MS % 60_000 === 0 ? `${AUTO_DL_POLL_MS / 60_000} min` : `${AUTO_DL_POLL_MS / 1000}s`}\` (${Math.round(AUTO_DL_POLL_MS / 1000)}s) │ *Watchdog timers:* ${runtime.watchdogTimer ? '✅' : '❌'}`,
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
  if (runtime.lastPollError) lines.push('', `⚠️ *Error del sondeo:* ${runtime.lastPollError}`)
  return lines.join('\n')
}

async function handler(m, { conn, command, args, isOwner }) {
  if (command !== 'crdl' && command !== 'cr') return
  if (!isOwner) return conn.sendMessage(m.chat, { text: '⛔ Solo el dueño.' }, { quoted: m })
  runtime.connection = conn

  const sub = String(args[0] || '').trim().toLowerCase()
  const action = sub.replace(/^-/, '')
  const groupJid = getCurrentGroupJid(m)
  const isGroup = Boolean(groupJid)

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

    const caption = `🧪 *Prueba Crunchy-automatic*\n\n📺 ${ep.series || ''}\n🎬 Episodio ${ep.epNum ?? ''}${ep.seasonNumber ? ` (T${ep.seasonNumber})` : ''}`
    await conn.sendMessage(m.chat, { text: `⏳ Probando descarga de *${ep.series || ep.id}* Ep ${ep.epNum ?? ''} (${ep.id})…\nEsto tarda unos minutos.` }, { quoted: m })

    runtime.running = true
    runtime.current = { episodeId: ep.id, series: ep.series || '', epNum: ep.epNum, seasonNumber: ep.seasonNumber, startedAt: Date.now(), progress: null }
    global.anidlRuntime ??= { activeJob: null }
    const testJob = { target: { id: ep.id }, startedAt: Date.now(), chat: m.chat, sender: m.sender }
    global.anidlRuntime.activeJob = testJob
    try {
      const { fileName } = await downloadAndSendEpisode({
        ep,
        episodeId: ep.id,
        targetJids: [m.chat],
        caption,
        onProgress: (progress) => { runtime.current.progress = progress },
      })
      return conn.sendMessage(m.chat, { text: `✅ *Descargado y enviado:*\n\`${fileName}\`` }, { quoted: m })
    } catch (err) {
      const msg = String(err?.message || err).slice(0, 300)
      const tokenHint = /token|401|40016|outdated|auth/i.test(msg)
        ? '\n\n💡 Puede ser el token de Crunchyroll: hay que re-hacer el login de AniDL.'
        : ''
      return conn.sendMessage(m.chat, { text: `❌ *Falló la prueba:*\n${msg}${tokenHint}` }, { quoted: m })
    } finally {
      if (global.anidlRuntime?.activeJob === testJob) global.anidlRuntime.activeJob = null
      runtime.running = false
      runtime.current = null
    }
  }

  if (action === 'on' || action === 'off') {
    const cfg = loadCfg()
    if (isGroup) {
      cfg.autoDlJids = normalizeGroupList(cfg.autoDlJids)
      // Activación independiente: solo modifica los destinos de descargas.
      // La lista targetJids pertenece exclusivamente a crunchyroll-notify.
      if (action === 'on') {
        if (!cfg.autoDlJids.includes(groupJid)) cfg.autoDlJids.push(groupJid)
      } else {
        cfg.autoDlJids = cfg.autoDlJids.filter(j => j !== groupJid)
      }
      saveCfg(cfg)
      if (action === 'on') void pollAutoDlEpisodes()
      const central = getAutoDlTargets(cfg)[0]
      return conn.sendMessage(m.chat, {
        text: action === 'on'
          ? `📥 Auto-descarga en este grupo: *ON ✅*\n\n${central === groupJid ? 'Este es el grupo central; aquí se publica primero cada episodio.' : `Grupo central: ${central || 'ninguno'}. Después se distribuye a los demás grupos.`}\n\nLos avisos de Crunchyroll no se activan; se configuran aparte.`
          : `📥 Auto-descarga en este grupo: *OFF ⏸️*\n\nEl grupo se quitó de la lista de auto-descarga; la configuración del notifier no se modificó.${central ? `\nGrupo central actual: ${central}` : ''}`,
      }, { quoted: m })
    }
    if (command === 'cr') {
      return conn.sendMessage(m.chat, { text: '⛔ Usa *.cr -on* o *.cr -off* dentro del grupo que quieras agregar o quitar.' }, { quoted: m })
    }
    cfg.autoDl = action === 'on'
    saveCfg(cfg)
    return conn.sendMessage(m.chat, { text: `📥 Auto-descarga global: *${cfg.autoDl ? 'ON ✅' : 'OFF ⏸️'}*` }, { quoted: m })
  }
  if (command === 'crdl' && action === 'clear') {
    const queue = loadQueue()
    const n = queue.length
    for (const item of queue) if (item.downloadedFile) { try { unlinkSync(item.downloadedFile) } catch {} }
    runtime.queue = []
    saveQueue()
    return conn.sendMessage(m.chat, { text: `🗑 Cola de auto-descarga vaciada (${n} episodio(s) descartados).` }, { quoted: m })
  }
  if (sub && !(action === 'dl' && command === 'cr')) {
    return conn.sendMessage(m.chat, { text: '💡 Comandos: *.cr -dl* (estado y grupos), *.cr -on*, *.cr -off*, *.cr -test [ID]*.' }, { quoted: m })
  }

  const status = await buildAutoDlStatus(m, conn)
  return conn.sendMessage(m.chat, { text: status }, { quoted: m })
}

handler.help = ['cr -dl', 'cr -on', 'cr -off', 'cr -test [id]', 'crdl [on|off|clear|test [id]]']
handler.tags = ['anime']
handler.command = /^(crdl|cr)$/i

// Exportados para pruebas locales (el cargador solo usa el default).
export { enqueueAutoDl, pollAutoDlEpisodes, processAutoDlQueueOnce, loadQueue, buildAutoDlFileName, parseSeasonText, resolveSeason, getCoverImage, buildAutoDlOptions }

if (!IS_TEST_CONTEXT) startAutoDlWorker()

export default handler
