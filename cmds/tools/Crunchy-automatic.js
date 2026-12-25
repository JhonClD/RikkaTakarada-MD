// Crunchy-automatic.js — Auto-descarga de episodios nuevos de Crunchyroll.
// Consume episodios nuevos de crunchyroll-notify vía globalThis.__crAutoDlEnqueue,
// descarga 720p con AniDL, recomprime 360p con dw4-compress y distribuye a autoDlJids.
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, statfsSync, unlinkSync, writeFileSync } from 'fs'
import { join, dirname, basename, extname } from 'path'
import { homedir } from 'os'
import { randomUUID } from 'crypto'
import { fileURLToPath } from 'url'
import {
  parseOptions,
  buildCommand,
  normalizeDubLanguage,
  resolveAniDLSetup,
  runAniDLDownload,
} from '../../src/libraries/anidl.js'
import { getCronIntervalMs, getLatestEpisodes, getSeriesTitle } from './crunchyroll-notify.js'
import jpegThumbnail from '../../src/libraries/jpeg-thumbnail.cjs'
import { compressDw4 } from '../../src/libraries/dw4-compress.js'
import axios from 'axios'
import https from 'https'
import { generateForwardMessageContent, generateWAMessageFromContent } from 'baileys'

const __dirname = dirname(fileURLToPath(import.meta.url))
const IS_TEST_CONTEXT = Boolean(process.env.NODE_TEST_CONTEXT)
const TMP_DIR = join(__dirname, '../../tmp/cr-notify')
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
const INLINE_VIDEO_MAX_BYTES = 0 // CID: todo como documento
const NOTIFY_IDLE_MAX_WAIT_MS = 90_000   // máx. espera a que Crunchyroll-notify termine su ciclo
const NOTIFY_BUSY_STALE_MS = 120_000     // si el flag lleva más que esto, se ignora (ciclo colgado)
const BOARD_OP_TIMEOUT_MS = 30_000       // tablero de progreso: nunca debe colgar el worker
const STUCK_JOB_MS = 6 * 60 * 60_000     // el watchdog libera un trabajo colgado tras 6 h
const RETRY_BACKOFF_MS = [60_000, 3 * 60_000, 10 * 60_000]
const MAX_RETRY_ROUNDS = 2               // rondas extra tras el enfriamiento de 6 h
const CATCHUP_LIMIT = 20                 // episodios recientes que se revisan al arrancar (como /crlist 20)
const CATCHUP_RETRY_DELAYS_MS = [45_000, 2 * 60_000, 5 * 60_000] // 1.er intento a los 45 s; reintenta si Crunchyroll falla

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

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

function withTimeout(promise, ms, label) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}: sin respuesta en ${Math.round(ms / 1000)}s`)), ms)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

// crunchyroll-notify marca globalThis.__crNotifyBusy mientras corre su ciclo.
function isNotifyBusy() {
  if (globalThis.__crNotifyBusy !== true) return false
  return Date.now() - Number(globalThis.__crNotifyBusySince || 0) < NOTIFY_BUSY_STALE_MS
}
async function waitForNotifyIdle(maxMs = NOTIFY_IDLE_MAX_WAIT_MS) {
  const started = Date.now()
  while (isNotifyBusy() && Date.now() - started < maxMs) await sleep(500)
}

function readJsonFile(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf-8')) } catch { return fallback }
}

function writeJsonAtomic(file, value, mode = undefined) {
  const tmp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  try {
    if (!existsSync(TMP_DIR)) mkdirSync(TMP_DIR, { recursive: true })
    const opts = mode !== undefined ? { encoding: 'utf-8', mode } : 'utf-8'
    writeFileSync(tmp, JSON.stringify(value, null, 2), opts)
    renameSync(tmp, file)
    return true
  } catch (error) {
    try { unlinkSync(tmp) } catch {}
    console.error(`[Crunchy-automatic] No se pudo guardar ${basename(file)}: ${error.message}`)
    return false
  }
}

function loadCfg() {
  try {
    const cfg = JSON.parse(readFileSync(CFG_PATH, 'utf-8'))
    if (!Array.isArray(cfg.targetJids)) cfg.targetJids = cfg.targetJids ? [cfg.targetJids] : []
    if (!Array.isArray(cfg.autoDlJids)) cfg.autoDlJids = []
    return cfg
  } catch { return { targetJids: [], autoDlJids: [] } }
}
function saveCfg(cfg) {
  // El notifier comparte este archivo y guarda aquí tokens OAuth.
  writeJsonAtomic(CFG_PATH, cfg, 0o600)
}

function loadQueue() {
  if (runtime.queue) return runtime.queue
  const data = readJsonFile(QUEUE_PATH, [])
  runtime.queue = Array.isArray(data) ? data : []
  return runtime.queue
}
function saveQueue() {
  writeJsonAtomic(QUEUE_PATH, runtime.queue || [])
}

function loadAutoDlSeen() {
  try {
    const data = JSON.parse(readFileSync(SEEN_PATH, 'utf-8'))
    return Array.isArray(data) ? data.filter(id => typeof id === 'string') : null
  } catch { return null }
}
function saveAutoDlSeen(ids) {
  // Conservar los MAX_SEEN_EPISODES más recientes (final del array).
  writeJsonAtomic(SEEN_PATH, [...new Set(ids)].slice(-MAX_SEEN_EPISODES))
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

async function notifyCentralError(text) {
  const targets = getAutoDlTargets(loadCfg())
  const central = targets[0]
  if (!central) return false
  try {
    await withTimeout(withLiveSocket(live => live.sendMessage(central, { text })), BOARD_OP_TIMEOUT_MS, 'Aviso de error')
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
function isRetryableFailure(entry) {
  return Boolean(entry?.episode?.id) && Number(entry.rounds || 1) <= MAX_RETRY_ROUNDS
}
// Devuelve solo los fallos aún en enfriamiento. Los vencidos con episodio guardado
// se conservan para que requeueExpiredFailures() los vuelva a encolar.
function getAutoDlCooldowns() {
  const failures = loadAutoDlFailures()
  const now = Date.now()
  const active = {}
  let changed = false
  for (const [id, entry] of Object.entries(failures)) {
    const expired = !entry || now - Number(entry.at || 0) >= FAILURE_COOLDOWN_MS
    if (!expired) { active[id] = entry; continue }
    if (!isRetryableFailure(entry)) { delete failures[id]; changed = true }
  }
  if (changed) writeJsonAtomic(FAILED_PATH, failures)
  return active
}
function setAutoDlCooldown(id, error, ep = null, priorRounds = 0) {
  if (!id) return
  const failures = loadAutoDlFailures()
  failures[String(id)] = {
    at: Date.now(),
    error: String(error?.message || error || '').slice(0, 300),
    rounds: (Number(priorRounds) || 0) + 1,
    ...(ep?.id ? { episode: ep } : {}),
  }
  writeJsonAtomic(FAILED_PATH, failures)
}
// Un episodio descartado tras 3 intentos ya no lo vuelve a detectar el notifier
// (lo marcó como visto), así que se reencola solo al vencer el enfriamiento.
function requeueExpiredFailures() {
  const failures = loadAutoDlFailures()
  const now = Date.now()
  let changed = false
  let queued = 0
  for (const [id, entry] of Object.entries(failures)) {
    if (!entry || now - Number(entry.at || 0) < FAILURE_COOLDOWN_MS) continue
    if (!isRetryableFailure(entry)) { delete failures[id]; changed = true; continue }
    const queue = loadQueue()
    if (queue.length >= MAX_QUEUE) break
    if (!queue.some(item => String(item.episodeId) === id)) {
      queue.push({
        key: `retry:${id}:${now}`, episodeId: entry.episode.id, episode: entry.episode,
        enqueuedAt: now, attempts: 0, lastError: entry.error || null, retryRound: Number(entry.rounds || 1),
      })
      saveQueue()
      saveAutoDlSeen([...(loadAutoDlSeen() || []), id])
      queued++
      console.log(`[Crunchy-automatic] Reintentando ${entry.episode.series || ''} Ep ${entry.episode.epNum ?? ''} (${id}) tras el enfriamiento (ronda ${entry.rounds}/${MAX_RETRY_ROUNDS}).`)
    }
    delete failures[id]
    changed = true
  }
  if (changed) writeJsonAtomic(FAILED_PATH, failures)
  return queued
}
function clearAutoDlCooldown(id) {
  const failures = loadAutoDlFailures()
  let changed = false
  for (const [key, entry] of Object.entries(failures)) {
    if (key === String(id) || String(entry?.episode?.id || '') === String(id)) {
      delete failures[key]
      changed = true
    }
  }
  if (changed) writeJsonAtomic(FAILED_PATH, failures)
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
  for (const candidate of [global.sock, global.conn, global.crConn, runtime.connection]) {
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

// Sub Español (ja-JP) se descarga con --hslang es-419: si el episodio ya trae su lista de
// subtítulos y ninguno es español, AniDL falla y el reintento no sirve de nada. Se espera
// a que lleguen (el aviso de pistas del notifier lo vuelve a encolar). Sin datos de subs
// (lista vacía o ausente) no se bloquea.
function lacksSpanishSubs(ep) {
  if (ep?.audioLocale !== 'ja-JP') return false
  const subs = Array.isArray(ep.subLocales) ? ep.subLocales : []
  if (!subs.length) return false
  return !subs.some(code => String(code).toLowerCase().startsWith('es-'))
}

function isAllowedAutoDlAudio(locale) {
  const value = String(locale || '').trim()
  return !value || Object.hasOwn(AUTO_DL_AUDIO, value)
}

function sanitizeFileNamePart(text) {
  return String(text || '')
    .replace(/[:\\/]/g, ' - ')
    .replace(/[*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

// Límite de 255 bytes por nombre en el sistema de archivos: recorta por bytes
// (no por caracteres, porque emoji/CJK ocupan varios bytes) sin partir un carácter.
const MAX_AUTO_DL_NAME_BYTES = 240
function truncateFileNameBytes(text, maxBytes) {
  let out = ''
  let bytes = 0
  for (const ch of String(text || '')) {
    const len = Buffer.byteLength(ch)
    if (bytes + len > maxBytes) break
    out += ch
    bytes += len
  }
  return out.trimEnd()
}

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

// Evita falsos positivos con letras sueltas ("To Be Hero X", "Beyblade X", "Gundam V").
const TRAILING_SINGLE_ROMAN_BLOCKLIST = new Set(['I', 'V', 'X', 'L', 'C', 'D', 'M'])

function parseSeasonText(text) {
  const raw = String(text || '')
  if (!raw.trim()) return null
  const patterns = [
    { re: /\b(?:Season|Temporada)\s+(\d{1,2})\b/i, number: (m) => Number(m[1]) },
    { re: /\b(?:Season|Temporada)\s+(One|Two|Three|Four|Five|Six|Seven|Eight|Nine|Ten)\b/i, number: (m) => WORD_NUMBERS_EN[m[1].toLowerCase()] },
    { re: /\b(\d{1,2})(?:st|nd|rd|th)\s+Season\b/i, number: (m) => Number(m[1]) },
    { re: /\b(First|Second|Third|Fourth|Fifth|Sixth|Seventh|Eighth|Ninth|Tenth)\s+Season\b/i, number: (m) => WORD_ORDINALS_EN[m[1].toLowerCase()] },
    { re: /\b(\d{1,2})[ªº]?\s+Temporada\b/i, number: (m) => Number(m[1]) },
    { re: /\b(Primera|Segunda|Tercera|Cuarta|Quinta|Sexta|Séptima|Octava|Novena|Décima)\s+Temporada\b/i, number: (m) => WORD_ORDINALS_ES[m[1].toLowerCase()] },
    { re: /\b(?:Season|Temporada)\s+([IVXLCDM]+)\b/i, number: (m) => romanToInt(m[1]) },
    // R + número (Code Geass R2); se excluyen solo R15/R18 (clasificación por edad, no temporada).
    { re: /\b([TS])\s?(\d{1,2})\b/i, number: (m) => Number(m[2]) },
    { re: /\bR(?!1[58]\b)(\d{1,2})\b/i, number: (m) => Number(m[1]) },
    // Romano suelto al final del título: solo multi-carácter (II, III, IV, VI… XV), no letras sueltas (X, V).
    {
      re: /\s+([IVXLCDM]{2,})\s*$/,
      number: (m) => {
        if (TRAILING_SINGLE_ROMAN_BLOCKLIST.has(m[1].toUpperCase())) return null
        const v = romanToInt(m[1])
        return v !== null && v >= 2 ? v : null
      },
    },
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
  let name = `${num}${seasonPart} ${audio.flag} ${romaji} ${audio.label} -CR (${quality}) [[𝗖𝗜𝗗]]${cleanExt}`
  if (Buffer.byteLength(name) > MAX_AUTO_DL_NAME_BYTES) {
    const fixedBytes = Buffer.byteLength(name) - Buffer.byteLength(romaji)
    let short = truncateFileNameBytes(romaji, Math.max(0, MAX_AUTO_DL_NAME_BYTES - fixedBytes))
    const cut = short.lastIndexOf(' ')
    if (cut > 20) short = short.slice(0, cut)
    name = `${num}${seasonPart} ${audio.flag} ${short} ${audio.label} -CR (${quality}) [[𝗖𝗜𝗗]]${cleanExt}`
    console.warn(`[Crunchy-automatic] Nombre recortado por largo (${Buffer.byteLength(name)} bytes): ${name}`)
  }
  return name
}

function kickAutoDlWorker(delayMs = 500) {
  if (!runtime.started || runtime.running) return
  if (runtime.timer) {
    clearTimeout(runtime.timer)
    runtime.timer = null
  }
  scheduleWorkerRun(delayMs)
}

function enqueueAutoDl(notification) {
  // También se aceptan avisos de pistas con subtítulos en español nuevos:
  // un episodio ya visto que nunca se descargó se encola cuando le llegan
  // los subs. Los guardas de abajo (ya en cola, ya entregado, cooldown,
  // cola llena) evitan duplicados y re-descargas.
  const isSpanishSubs = notification?.type === 'tracks' && notification.spanishSubsAdded === true
  if (!notification || (notification.type !== 'episode' && !isSpanishSubs)) return false
  const ep = notification.episode
  if (!ep?.id) return false
  // Solo se auto-descargan Sub Español (ja-JP), Latino (es-419) y Castellano (es-ES).
  // Otros audios (inglés, portugués, etc.) se ignoran; si no viene audio, se deja pasar.
  if (!isAllowedAutoDlAudio(ep.audioLocale)) {
    console.log(`[Crunchy-automatic] Omitido ${ep.series || ''} Ep ${ep.epNum ?? ''} (${ep.id}): audio ${ep.audioLocale} fuera de ja-JP/es-419/es-ES.`)
    return false
  }
  // Sin subtítulos en español todavía: no encolar ni marcar como visto; se espera a los subs.
  if (lacksSpanishSubs(ep)) {
    console.log(`[Crunchy-automatic] En espera ${ep.series || ''} Ep ${ep.epNum ?? ''} (${ep.id}): sin subtítulos en español (solo ${(ep.subLocales || []).join(', ')}).`)
    return false
  }
  if (String(loadDeliveryStats().lastDetected?.episodeId || '') !== String(ep.id)) recordAutoDlDetection(ep)
  const cfg = loadCfg()
  if (cfg.autoDl === false || !getAutoDlTargets(cfg).length) return false
  const episodeId = String(ep.id)
  // Si es la primera vez que llegan subtítulos en español, se descarta el ID
  // del episodio (enfriamiento y entrega anterior) para que se re-encole como
  // nuevo: si no trae subs en español, no se guarda como hecho. Si ya tenía
  // subs en español antes, no se descarta (sin duplicados).
  if (isSpanishSubs) {
    const addedSpanish = (notification.addedSubLocales || []).map(l => String(l).toLowerCase()).filter(l => l.startsWith('es-'))
    const hadSpanishBefore = (ep.subLocales || []).some(l => {
      const loc = String(l).toLowerCase()
      return loc.startsWith('es-') && !addedSpanish.includes(loc)
    })
    if (!hadSpanishBefore) {
      clearAutoDlCooldown(episodeId)
      forgetAutoDlSeen(episodeId)
    }
  }
  const queue = loadQueue()
  const seen = loadAutoDlSeen() || []
  if (queue.some(item => item.key === notification.key || String(item.episodeId) === episodeId)) {
    saveAutoDlSeen([...seen, episodeId])
    return false
  }
  if (getAutoDlCooldowns()[episodeId]) return false
  if (seen.includes(episodeId)) return false
  // Si la cola está llena, devolver false SIN marcar seen para que el notifier
  // pueda reintentar este episodio en un ciclo posterior.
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
  // No arrancar de inmediato: el notifier sigue en su ciclo (envíos/estado). El worker
  // además espera a que termine (waitForNotifyIdle), esto solo da margen extra.
  kickAutoDlWorker(3_000)
  return true
}

// --- Portadas ---
const COVERS_DIR = join(TMP_DIR, 'covers')
const MAX_COVER_BYTES = 1024 * 1024
const MAX_COVER_SOURCE_BYTES = 15 * 1024 * 1024

function coverCachePath(url) {
  let hash = 5381
  for (let i = 0; i < url.length; i++) hash = ((hash << 5) + hash + url.charCodeAt(i)) >>> 0
  return join(COVERS_DIR, `${hash.toString(16)}.jpg`)
}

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
        maxContentLength: MAX_COVER_SOURCE_BYTES,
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
    // Validar contra MAX_COVER_SOURCE_BYTES (15 MB) antes de convertir; el límite de 1 MB aplica al JPEG final.
    if (!source.length || source.length > MAX_COVER_SOURCE_BYTES) {
      console.warn(`[Crunchy-automatic] Portada descartada ${url}: tamaño origen ${source.length} bytes.`)
      return null
    }
    const isJpeg = source.length >= 3 && source[0] === 0xFF && source[1] === 0xD8 && source[2] === 0xFF
    const isKnownImage = isJpeg
      || (source.length >= 8 && source.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])))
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
      console.warn(`[Crunchy-automatic] Portada descartada ${url}: la conversión no dio un JPEG válido (<= 1 MB).`)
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
  if (!seriesCover && ep?.seriesTitleEn && ep.seriesTitleEn !== ep.series) {
    try { seriesCover = (await getSeriesTitle(ep.seriesTitleEn, ep.seasonNumber))?.cover || null } catch {}
  }
  const candidates = [...new Set([seriesCover, ep?.image].map((u) => String(u || '').trim()).filter(Boolean))]
  const retryDelayMs = globalThis.__crAutoDlCoverRetryDelayMs ?? 4000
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

      if (alreadySet.has(jid)) continue

      let message
      if (index > 0 && centralVideoMessage) {
        try {
          message = await withLiveSocket(live => {
            if (typeof live.relayMessage !== 'function') throw new Error('FORWARD_UNAVAILABLE')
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

const AUTO_DL_VARIANTS = [
  { label: '720p', quality: 3 },
  { label: '360p', from: '720p', asDocument: true },
]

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

function getDownloadedFiles(item) {
  if (!item) return {}
  if (item.downloadedFile && !item.downloadedFiles) {
    try { unlinkSync(item.downloadedFile) } catch {}
    item.downloadedFile = null
  }
  if (!item.downloadedFiles || typeof item.downloadedFiles !== 'object' || Array.isArray(item.downloadedFiles)) item.downloadedFiles = {}
  return item.downloadedFiles
}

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

function isVariantFullyDelivered(item, label, recipients, needsCover) {
  if (!item || !recipients.length) return false
  const sent = getVariantSent(item, label)
  const videoSet = new Set(sent.video)
  if (!recipients.every(jid => videoSet.has(jid))) return false
  if (!needsCover) return true
  const coverSet = new Set(sent.cover)
  return recipients.every(jid => coverSet.has(jid))
}

function deleteDownloadedFiles(item) {
  const files = item ? getDownloadedFiles(item) : {}
  for (const path of Object.values(files)) { try { if (path) unlinkSync(path) } catch {} }
  if (item) item.downloadedFiles = {}
}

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
  const [filePath, ...extraVideos] = result.videos
  // Limpiar posibles salidas duplicadas que AniDL haya dejado junto al video principal.
  for (const extra of extraVideos) {
    if (extra && extra !== filePath) { try { unlinkSync(extra) } catch {} }
  }
  const newName = buildAutoDlFileName(ep, extname(filePath), variant.label)
  let renamedPath = join(dirname(filePath), newName)
  if (renamedPath !== filePath) {
    let n = 2
    while (existsSync(renamedPath)) {
      renamedPath = join(dirname(filePath), newName.replace(/(\.[^.]+)$/, ` (${n})$1`))
      n++
    }
    try { renameSync(filePath, renamedPath) } catch (err) { console.warn(`[Crunchy-automatic] No se pudo renombrar a ${renamedPath}: ${err?.message || err}`); renamedPath = filePath }
  }
  return renamedPath
}

async function compressAutoDlVariant({ sourcePath, ep, onProgress }) {
  const outPath = join(dirname(sourcePath), `${basename(sourcePath, extname(sourcePath))}-360p-tmp${extname(sourcePath) || '.mp4'}`)
  const doCompress = globalThis.__crAutoDlCompressDw4 || compressDw4
  console.log(`[Crunchy-automatic] Recomprimiendo a 360p ${ep.series || ''} Ep ${ep.epNum ?? ''}...`)
  let produced = outPath
  try {
    const result = await doCompress(sourcePath, outPath, {
      label: 'DW4-360p',
      onProgress: onProgress ? () => { try { onProgress({ stage: 'Comprimiendo a 360p' }) } catch {} } : undefined,
    })
    produced = result?.filePath || outPath
    if (!existsSync(produced)) throw new Error('La compresión a 360p no generó archivo.')
  } catch (err) {
    // Limpiar temporal parcial si ffmpeg falló a mitad.
    try { if (existsSync(outPath)) unlinkSync(outPath) } catch {}
    throw err
  }
  const newName = buildAutoDlFileName(ep, extname(produced), '360p')
  let renamedPath = join(dirname(produced), newName)
  if (renamedPath !== produced) {
    let n = 2
    while (existsSync(renamedPath)) {
      renamedPath = join(dirname(produced), newName.replace(/(\.[^.]+)$/, ` (${n})$1`))
      n++
    }
    try { renameSync(produced, renamedPath) } catch (err) { console.warn(`[Crunchy-automatic] No se pudo renombrar a ${renamedPath}: ${err?.message || err}`); renamedPath = produced }
  }
  return renamedPath
}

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

function formatAutoDlStatus(ep, progress) {
  const head = `⏳ Descargando *${ep.series || ep.id}* Ep ${ep.epNum ?? ''} (${ep.id})`
  return `${head}\n${formatDownloadPhase(progress)}`
}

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

  const recipients = [...new Set(targetJids.filter(Boolean))]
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

  const variantPaths = []
  try {
    for (const variant of AUTO_DL_VARIANTS) {
      variantPaths.push({ variant, path: await ensureVariant(variant) })
    }
    await waitForNotifyIdle(30_000)
    const maxBytes = (setup.maxMb || 1950) * 1024 * 1024
    const firstAlreadyHasAllCovers = isVariantFullyDelivered(item, AUTO_DL_VARIANTS[0].label, recipients, true)
    const coverImage = firstAlreadyHasAllCovers ? null : await getCoverImage(ep)
    const fileNames = []
    let sentJids = []

    for (let index = 0; index < variantPaths.length; index++) {
      const { variant, path: renamedPath } = variantPaths[index]
      fileNames.push(basename(renamedPath))

      // Si esta variante ya se entregó completa en un intento previo, evitar ffmpeg y envío.
      const needsCover = index === 0 && Boolean(coverImage)
      if (isVariantFullyDelivered(item, variant.label, recipients, needsCover)) {
        sentJids = [...recipients]
        continue
      }

      let videoThumbnail = null
      try {
        const createThumb = globalThis.__crAutoDlCreateThumbnail || jpegThumbnail.createJpegThumbnail
        videoThumbnail = await createThumb(renamedPath)
      } catch {}

      let sendResult
      try {
        try { onProgress?.({ stage: 'uploading', stageLabel: `Subiendo ${variant.label}`, variant: variant.label }) } catch {}
        sendResult = await sendVideoToTargets(
          renamedPath, caption, recipients, maxBytes,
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
          : `Entrega parcial (${variant.label}): ${failureDetails || `faltó enviar a ${recipients.length} grupo(s)`}.`)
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
    console.log(`[Crunchy-automatic] Entrega completa ${episodeId} a ${sentJids.length} grupo(s).`)
    return { fileNames, fileName: fileNames[0] || '', sentJids }
  } finally {
    if (!item) {
      for (const path of producedPaths) { try { unlinkSync(path) } catch {} }
    }
  }
}

function removeQueueItem(item) {
  const queue = loadQueue()
  const idx = queue.findIndex(q => q === item || (q.key && q.key === item.key))
  if (idx !== -1) queue.splice(idx, 1)
}

async function processAutoDlQueueOnce() {
  if (runtime.running) return { processed: false, reason: 'running' }
  if (global.anidlRuntime?.activeJob) {
    // Aviso una sola vez por racha: sin este log la cola se quedaría parada
    // en silencio si otro trabajo de AniDL dejara un activeJob obsoleto.
    if (!runtime.anidlBusyLogged) {
      runtime.anidlBusyLogged = true
      console.warn(`[Crunchy-automatic] AniDL ocupado (${global.anidlRuntime.activeJob?.target?.id || 'otro trabajo'}); la cola espera.`)
    }
    return { processed: false, reason: 'anidl_busy' }
  }
  runtime.anidlBusyLogged = false
  try { requeueExpiredFailures() } catch (err) { console.warn(`[Crunchy-automatic] requeueExpiredFailures: ${err?.message || err}`) }
  const queue = loadQueue()
  if (!queue.length) return { processed: false, reason: 'empty' }
  const targetJids = getAutoDlTargets(loadCfg())
  if (!targetJids.length) return { processed: false, reason: 'no_targets' }

  // Primer episodio cuyo reintento ya toca (los fallidos esperan con backoff).
  const nowTs = Date.now()
  const item = queue.find(q => !q.nextAttemptAt || Number(q.nextAttemptAt) <= nowTs)
  if (!item) return { processed: false, reason: 'backoff' }
  runtime.running = true
  const startedAt = Date.now()
  runtime.current = {
    episodeId: item.episodeId,
    series: item.episode?.series || '',
    epNum: item.episode?.epNum,
    seasonNumber: item.episode?.seasonNumber,
    startedAt,
    progress: null,
    queued: true,
    key: item.key,
  }
  global.anidlRuntime ??= { activeJob: null }
  const workerJob = { target: { id: item.episodeId }, startedAt, source: 'autodl' }
  global.anidlRuntime.activeJob = workerJob
  runtime.jobToken = workerJob

  // Tablero de progreso (best-effort sin withLiveSocket para nunca bloquear el worker 100s).
  const centralJid = targetJids[0]
  let boardKey = null
  let boardClosed = false
  let lastBoardText = ''
  let lastBoardEditAt = 0
  let lastBoardStage = null

  const editBoard = async (text, force = false) => {
    if (boardClosed || !boardKey || text === lastBoardText) return
    if (!force && Date.now() - lastBoardEditAt < 4000) return
    const live = getAutoDlConn()
    if (!live) return
    lastBoardText = text
    lastBoardEditAt = Date.now()
    try { await withTimeout(live.sendMessage(centralJid, { text, edit: boardKey }), BOARD_OP_TIMEOUT_MS, 'Editar tablero') } catch {}
  }
  const removeBoard = async () => {
    boardClosed = true
    if (!boardKey) return
    const key = boardKey
    boardKey = null
    const live = getAutoDlConn()
    if (!live) return
    try { await withTimeout(live.sendMessage(centralJid, { delete: key }), BOARD_OP_TIMEOUT_MS, 'Borrar tablero') } catch {}
  }

  try {
    // No competir con el ciclo de Crunchyroll-notify (envíos, estado y consultas a CR).
    await waitForNotifyIdle()
    const live = getAutoDlConn()
    if (live) {
      const initial = formatAutoDlStatus(item.episode, null)
      const boardMsg = await withTimeout(live.sendMessage(centralJid, { text: initial }), BOARD_OP_TIMEOUT_MS, 'Crear tablero')
      boardKey = boardMsg?.key || null
      lastBoardText = initial
    }
  } catch {}

  try {
    const result = await downloadAndSendEpisode({
      ep: item.episode,
      episodeId: item.episodeId,
      targetJids,
      item,
      onProgress: (progress) => {
        if (runtime.current) runtime.current.progress = progress
        const stageChanged = progress?.stage !== lastBoardStage
        lastBoardStage = progress?.stage
        void editBoard(formatAutoDlStatus(item.episode, progress), stageChanged)
      },
    })
    removeQueueItem(item)
    deleteDownloadedFiles(item)
    clearAutoDlCooldown(item.episodeId)
    recordAutoDlSuccess(item.episode, result.sentJids?.length || targetJids.length, Date.now() - startedAt)
    saveQueue()
    return { processed: true, episodeId: item.episodeId }
  } catch (err) {
    if (err?.crAutoDlAlreadySent) item.alreadySent = err.crAutoDlAlreadySent
    if (err?.code === 'LOW_DISK' || err?.code === 'NOT_READY') {
      return { processed: false, reason: err.code === 'LOW_DISK' ? 'low_disk' : 'anidl_not_ready' }
    }
    const isPermanent = err?.code === 'FILE_TOO_LARGE'
    item.attempts = isPermanent ? MAX_ATTEMPTS : (item.attempts || 0) + 1
    item.lastError = String(err?.message || err).slice(0, 300)
    // Backoff entre intentos: reintentar a los 20 s agotaba los 3 intentos en un minuto
    // (rate-limit de CR, red caída) y el episodio se perdía.
    if (item.attempts < MAX_ATTEMPTS) {
      item.nextAttemptAt = Date.now() + (RETRY_BACKOFF_MS[Math.min(item.attempts - 1, RETRY_BACKOFF_MS.length - 1)] || 60_000)
    }
    runtime.lastError = item.lastError
    runtime.lastErrorAt = Date.now()
    recordAutoDlError(item.episode, err)
    console.error(`[Crunchy-automatic] Falló ${item.episodeId} (intento ${item.attempts}/${MAX_ATTEMPTS}): ${item.lastError}`)
    if (item.attempts >= MAX_ATTEMPTS) {
      removeQueueItem(item)
      setAutoDlCooldown(item.episodeId, err, isPermanent ? null : item.episode, item.retryRound || 0)
      forgetAutoDlSeen(item.episodeId)
      deleteDownloadedFiles(item)
      console.warn(`[Crunchy-automatic] Descartado ${item.episodeId} tras ${item.attempts} intento(s).`)
      const noticeKey = item.lastError || ''
      if (noticeKey !== runtime.lastErrorNotice || Date.now() - (runtime.lastErrorNoticeAt || 0) >= 3600_000) {
        runtime.lastErrorNotice = noticeKey
        runtime.lastErrorNoticeAt = Date.now()
        const ep = item.episode || {}
        const epLabel = `Episodio ${ep.epNum ?? ''}${ep.seasonNumber > 1 ? ` (T${ep.seasonNumber})` : ''}`
        void notifyCentralError(`❌ *Error en Crunchy-automatic*\n\n📺 *${ep.series || 'Sin título'}* — ${epLabel}\n💬 ${String(item.lastError || '').slice(0, 300)}\n🗑 Descartado tras ${item.attempts} ${item.attempts === 1 ? 'intento' : 'intentos'}.`)
      }
    }
    saveQueue()
    return { processed: false, reason: 'error', error: item.lastError }
  } finally {
    await removeBoard()
    if (global.anidlRuntime?.activeJob === workerJob) global.anidlRuntime.activeJob = null
    // Si el watchdog ya liberó este trabajo por colgado, no pisar el estado del siguiente.
    if (runtime.jobToken === workerJob) {
      runtime.jobToken = null
      runtime.running = false
      runtime.current = null
    }
  }
}

function scheduleWorkerRun(delayMs = WORKER_INTERVAL_MS) {
  if (!runtime.started || runtime.running || runtime.timer) return
  runtime.timer = setTimeout(async () => {
    if (!runtime.timer) return
    runtime.timer = null
    let result = null
    try { result = await processAutoDlQueueOnce() } catch (err) {
      console.error(`[Crunchy-automatic] Worker: ${err?.message || err}`)
    } finally {
      // Si se procesó un episodio y aún hay cola, seguir pronto (2 s) en vez de esperar 20 s.
      const nextDelay = result?.processed && loadQueue().length > 0 ? 2_000 : WORKER_INTERVAL_MS
      scheduleWorkerRun(nextDelay)
    }
  }, delayMs)
  runtime.timer.unref?.()
}

// Recuperación tras estar apagado: pide los últimos N episodios (lo mismo que /crlist N)
// y encola por ID los que aún no se gestionaron. "Gestionado" = ya está en la lista de
// vistos, en el historial de entregas, en cola o en enfriamiento tras un fallo.
async function catchUpMissedEpisodes({ limit = CATCHUP_LIMIT, seedIfFirstRun = true } = {}) {
  const cfg = loadCfg()
  if (cfg.autoDl === false || !getAutoDlTargets(cfg).length) return { skipped: 'disabled' }
  await waitForNotifyIdle()
  const episodes = (await (globalThis.__crAutoDlGetLatest || getLatestEpisodes)(limit)) || []
  const result = { checked: episodes.length, queued: [], alreadyHandled: 0, rejected: 0, rejectedList: [], seeded: false }
  if (!episodes.length) return result

  const seenList = loadAutoDlSeen()
  const handled = new Set((seenList || []).map(String))
  for (const delivery of loadDeliveryStats().deliveries) {
    if (delivery?.episodeId) handled.add(String(delivery.episodeId))
  }
  // Primera vez (sin historial alguno): sembrar en silencio para no bajar 20 episodios viejos.
  if (seedIfFirstRun && !handled.size) {
    saveAutoDlSeen(episodes.map(ep => String(ep.id)))
    result.seeded = true
    return result
  }
  // El browse viene del más nuevo al más viejo; se encola del más viejo al más nuevo.
  for (const ep of [...episodes].reverse()) {
    if (!ep?.id) continue
    const id = String(ep.id)
    if (handled.has(id)) { result.alreadyHandled++; continue }
    // Recuperación (manual y automática al arrancar): quita el enfriamiento.
    clearAutoDlCooldown(id)
    // enqueueAutoDl vuelve a validar cola, enfriamiento, audio permitido y cola llena.
    if (enqueueAutoDl({ type: 'episode', key: `catchup:${id}`, episode: ep }) === true) result.queued.push(ep)
    else {
      result.rejected++
      const reason = !isAllowedAutoDlAudio(ep.audioLocale) ? `audio ${ep.audioLocale || '?'}`
        : lacksSpanishSubs(ep) ? 'sin subs en español'
        : loadQueue().some(item => String(item.episodeId) === id) ? 'ya en cola'
        : getAutoDlCooldowns()[id] ? 'en enfriamiento'
        : (loadAutoDlSeen() || []).includes(id) ? 'ya visto' : 'cola llena u otro'
      result.rejectedList.push({ ep, reason })
      console.log(`[Crunchy-automatic] Sync rechazado ${ep.series || ''} Ep ${ep.epNum ?? ''} (${id}): ${reason}.`)
    }
  }
  return result
}

function scheduleStartupCatchUp(attempt = 0) {
  if (runtime.catchUpDone || attempt >= CATCHUP_RETRY_DELAYS_MS.length) return
  const timer = setTimeout(async () => {
    try {
      const res = await catchUpMissedEpisodes({ seedIfFirstRun: true })
      runtime.catchUpDone = true
      if (res.skipped) console.log('[Crunchy-automatic] Recuperación al arrancar omitida: auto-descarga desactivada o sin grupos.')
      else if (res.seeded) console.log(`[Crunchy-automatic] Recuperación al arrancar: primera vez, ${res.checked} episodios marcados como vistos (sin descargar).`)
      else console.log(`[Crunchy-automatic] Recuperación al arrancar: ${res.checked} revisados, ${res.queued.length} encolados, ${res.alreadyHandled} ya gestionados, ${res.rejected} rechazados.`)
    } catch (err) {
      console.warn(`[Crunchy-automatic] Recuperación al arrancar falló (intento ${attempt + 1}): ${err?.message || err}`)
      scheduleStartupCatchUp(attempt + 1)
    }
  }, CATCHUP_RETRY_DELAYS_MS[attempt])
  timer.unref?.()
}

function startAutoDlWorker() {
  if (runtime.started) return
  runtime.started = true
  scheduleWorkerRun()
  scheduleStartupCatchUp()
  if (!runtime.watchdogTimer) {
    runtime.watchdogTimer = setInterval(() => {
      if (!runtime.started) return
      if (runtime.running && runtime.jobToken && runtime.current?.startedAt
        && Date.now() - runtime.current.startedAt > STUCK_JOB_MS) {
        console.warn(`[Crunchy-automatic] Watchdog: trabajo colgado (${runtime.current.episodeId}) por más de ${Math.round(STUCK_JOB_MS / 3_600_000)} h; liberando la cola.`)
        if (global.anidlRuntime?.activeJob === runtime.jobToken) global.anidlRuntime.activeJob = null
        runtime.jobToken = null
        runtime.running = false
        runtime.current = null
      }
      if (!runtime.timer && !runtime.running) {
        console.warn('[Crunchy-automatic] Watchdog: restaurando el temporizador de cola.')
        scheduleWorkerRun(1_000)
      }
    }, WATCHDOG_INTERVAL_MS)
    runtime.watchdogTimer.unref?.()
  }
}

// Hooks compartidos con crunchyroll-notify.js
globalThis.__crAutoDlEnqueue = enqueueAutoDl
globalThis.__crAutoDlIsQueueFull = () => loadQueue().length >= MAX_QUEUE
globalThis.__crAutoDlIsEnabled = () => {
  const cfg = loadCfg()
  return cfg.autoDl !== false && getAutoDlTargets(cfg).length > 0
}

function normalizeGroupJid(jid) {
  if (typeof jid !== 'string') return ''
  const clean = jid.trim().replace(/:\d+(?=@g\.us$)/, '')
  return clean.endsWith('@g.us') ? clean : ''
}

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

  if (action === 'test') {
    if (runtime.running) {
      return conn.sendMessage(m.chat, { text: '⏳ Ya hay una descarga en curso (worker). Espera a que termine y prueba de nuevo.' }, { quoted: m })
    }
    if (global.anidlRuntime?.activeJob) {
      return conn.sendMessage(m.chat, { text: '⏳ AniDL está ocupado con otra descarga. Espera a que termine y prueba de nuevo.' }, { quoted: m })
    }

    // Reservar el lock ANTES de consultar Crunchyroll para evitar que el worker arranque en paralelo.
    runtime.running = true
    global.anidlRuntime ??= { activeJob: null }
    const testJob = { target: { id: args[1] || 'latest' }, startedAt: Date.now(), chat: m.chat, sender: m.sender, source: 'test' }
    global.anidlRuntime.activeJob = testJob

    let ep = null
    let statusKey = null
    let statusClosed = false
    try {
      const rawId = String(args[1] || '').replace(/[`'"]/g, '').trim()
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
      testJob.target.id = ep.id

      const initialStatus = `⏳ Probando descarga de *${ep.series || ep.id}* Ep ${ep.epNum ?? ''} (${ep.id})…\nEsto tarda unos minutos.`
      const statusMsg = await conn.sendMessage(m.chat, { text: initialStatus }, { quoted: m })
      statusKey = statusMsg?.key || null
      let lastStatusText = initialStatus
      let lastEditAt = 0
      let lastStage = null

      const editStatus = async (text, force = false) => {
        if (statusClosed || !statusKey || text === lastStatusText) return
        if (!force && Date.now() - lastEditAt < 4000) return
        lastStatusText = text
        lastEditAt = Date.now()
        try { await conn.sendMessage(m.chat, { text, edit: statusKey }) } catch {}
      }
      const finishStatus = async (text) => {
        statusClosed = true
        if (statusKey) {
          try { await conn.sendMessage(m.chat, { text, edit: statusKey }); return } catch {}
        }
        await conn.sendMessage(m.chat, { text }, { quoted: m })
      }

      runtime.current = { episodeId: ep.id, series: ep.series || '', epNum: ep.epNum, seasonNumber: ep.seasonNumber, startedAt: Date.now(), progress: null }
      try {
        await downloadAndSendEpisode({
          ep,
          episodeId: ep.id,
          targetJids: [m.chat],
          onProgress: (progress) => {
            if (runtime.current) runtime.current.progress = progress
            const stageChanged = progress?.stage !== lastStage
            lastStage = progress?.stage
            void editStatus(formatTestStatus(ep, progress), stageChanged)
          },
        })
        statusClosed = true
        if (statusKey) await conn.sendMessage(m.chat, { delete: statusKey }).catch(() => {})
        return
      } catch (err) {
        const msg = String(err?.message || err).slice(0, 300)
        const tokenHint = /token|401|40016|outdated|auth/i.test(msg)
          ? '\n\n💡 Puede ser el token de Crunchyroll: hay que re-hacer el login de AniDL.'
          : ''
        await finishStatus(`❌ *Falló la prueba:*\n${msg}${tokenHint}`)
        return
      }
    } catch (err) {
      return conn.sendMessage(m.chat, { text: `❌ No pude consultar Crunchyroll: ${String(err?.message || err).slice(0, 200)}` }, { quoted: m })
    } finally {
      statusClosed = true
      if (global.anidlRuntime?.activeJob === testJob) global.anidlRuntime.activeJob = null
      runtime.running = false
      runtime.current = null
    }
  }

  if (action === 'sync' || action === 'recuperar') {
    const parsed = args[1] === undefined ? CATCHUP_LIMIT : Number(args[1])
    if (!Number.isInteger(parsed) || parsed < 1) {
      return conn.sendMessage(m.chat, { text: '💡 Uso: *.cr -sync [número]* (1-50, por defecto 20)\nRevisa los últimos episodios y encola los que no se hayan gestionado (compara por ID).' }, { quoted: m })
    }
    const limit = Math.min(50, parsed)
    try {
      const res = await catchUpMissedEpisodes({ limit, seedIfFirstRun: false })
      if (res.skipped) {
        return conn.sendMessage(m.chat, { text: '⛔ La auto-descarga está desactivada o no hay grupos configurados (*.cr -on*).' }, { quoted: m })
      }
      const list = res.queued.map(ep => `• ${ep.series || ep.id} Ep ${ep.epNum ?? ''} (\`${ep.id}\`)`).join('\n')
      const rejectedList = (res.rejectedList || []).map(({ ep, reason }) => `• ${ep.series || ep.id} Ep ${ep.epNum ?? ''} — ${reason}`).join('\n')
      return conn.sendMessage(m.chat, {
        text: `🔄 *Recuperación de episodios*\n\nRevisados: *${res.checked}*\nEncolados: *${res.queued.length}*\nYa gestionados: *${res.alreadyHandled}*\nRechazados: *${res.rejected}*${list ? `\n\n${list}` : ''}${rejectedList ? `\n\n${rejectedList}` : ''}`,
      }, { quoted: m })
    } catch (err) {
      return conn.sendMessage(m.chat, { text: `❌ No pude consultar Crunchyroll: ${String(err?.message || err).slice(0, 200)}` }, { quoted: m })
    }
  }

  if (action === 'requeue' || action === 'reencolar' || action === 're') {
    const ids = [...new Set(args.slice(1).join(' ').split(/[\s,;]+/)
      .map(v => v.replace(/[`'"]/g, '').trim()).filter(Boolean))]
    if (!ids.length) {
      return conn.sendMessage(m.chat, { text: '💡 Uso: *.cr -requeue <ID> [ID2 ID3…]*\nEj: *.cr -requeue GE00389708JAJP*\nEl ID sale de *crlist* o del tablero de progreso.' }, { quoted: m })
    }
    if (ids.length > 10) {
      return conn.sendMessage(m.chat, { text: '⛔ Máximo 10 IDs por comando.' }, { quoted: m })
    }
    const cfg = loadCfg()
    if (!getAutoDlTargets(cfg).length) {
      return conn.sendMessage(m.chat, { text: '⛔ No hay grupos de auto-descarga configurados. Usa *.cr -on* en el grupo central primero.' }, { quoted: m })
    }

    // Fuentes del episodio: browse profundo completo (5 págs.), fallo guardado o última detección.
    let latest = null
    const getLatest = async () => {
      if (latest) return latest
      try { latest = await (globalThis.__crAutoDlGetLatest || getLatestEpisodes)(500) } catch { latest = [] }
      return latest
    }
    const lines = []
    let queuedCount = 0
    for (const rawId of ids) {
      const lower = rawId.toLowerCase()
      const queue = loadQueue()
      const inQueue = queue.find(item => String(item.episodeId).toLowerCase() === lower)
      if (inQueue) { lines.push(`⏳ \`${rawId}\`: ya está en cola.`); continue }
      if (runtime.running && String(runtime.current?.episodeId || '').toLowerCase() === lower) {
        lines.push(`⏳ \`${rawId}\`: se está descargando ahora mismo.`); continue
      }
      const failures = loadAutoDlFailures()
      const failedKey = Object.keys(failures).find(k => k.toLowerCase() === lower)
      const detected = runtime.lastDetected?.episode
      let ep = (await getLatest()).find(e => String(e.id).toLowerCase() === lower)
        || (failedKey ? failures[failedKey]?.episode : null)
        || (String(detected?.id || '').toLowerCase() === lower ? detected : null)
      if (!ep?.id) {
        lines.push(`❌ \`${rawId}\`: no lo encontré en el browse profundo de Crunchyroll.`); continue
      }
      if (lacksSpanishSubs(ep)) {
        lines.push(`⏸ \`${rawId}\`: aún no tiene subtítulos en español (solo ${(ep.subLocales || []).join(', ')}). Se descargará cuando lleguen.`); continue
      }
      if (queue.length >= MAX_QUEUE) {
        lines.push(`⛔ \`${rawId}\`: la cola está llena (${MAX_QUEUE}). Espera a que baje.`); continue
      }
      // Reencolado manual: ignora enfriamiento y "visto".
      clearAutoDlCooldown(ep.id)
      if (failedKey && failedKey !== String(ep.id)) clearAutoDlCooldown(failedKey)
      queue.push({
        key: `manual:${ep.id}:${Date.now()}`,
        episodeId: ep.id,
        episode: ep,
        enqueuedAt: Date.now(),
        attempts: 0,
        lastError: null,
      })
      saveQueue()
      saveAutoDlSeen([...(loadAutoDlSeen() || []), String(ep.id)])
      queuedCount++
      console.log(`[Crunchy-automatic] Reencolado manual ${ep.series || ''} Ep ${ep.epNum ?? ''} (${ep.id}) — cola: ${queue.length}.`)
      lines.push(`✅ \`${ep.id}\`: *${ep.series || ep.id}* Ep ${ep.epNum ?? ''} reencolado (posición ${queue.length}).`)
    }
    if (queuedCount) kickAutoDlWorker(1_500)
    return conn.sendMessage(m.chat, { text: `🔁 *Reencolar episodios*\n\n${lines.join('\n')}` }, { quoted: m })
  }

  if (action === 'on' || action === 'off') {
    const cfg = loadCfg()
    const argJid = parseGroupArg(args[1])
    if (args[1] && !argJid) {
      return conn.sendMessage(m.chat, { text: `❌ Ese ID no es un grupo válido.\n\nUsa el ID del grupo: *120363240729608322@g.us* o solo los números *120363240729608322*.\nUn @lid es un usuario, no un grupo.` }, { quoted: m })
    }
    const targetJid = argJid || groupJid
    if (targetJid) {
      cfg.autoDlJids = normalizeGroupList(cfg.autoDlJids)
      if (action === 'on') {
        if (!cfg.autoDlJids.includes(targetJid)) cfg.autoDlJids.push(targetJid)
        // Reactivar bandera global si antes se usó crdl off.
        if (cfg.autoDl === false) cfg.autoDl = true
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
    // Si el worker está descargando queue[0], conservar ese item activo y vaciar solo los pendientes.
    const activeKey = runtime.running && runtime.current?.queued ? runtime.current.key : null
    const kept = []
    let removed = 0
    for (const item of queue) {
      if (activeKey && item.key === activeKey) {
        kept.push(item)
      } else {
        deleteDownloadedFiles(item)
        removed++
      }
    }
    runtime.queue = kept
    saveQueue()
    return conn.sendMessage(m.chat, {
      text: `🗑 Cola de auto-descarga vaciada (${removed} episodio(s) descartados${kept.length ? '; la descarga en curso continúa' : ''}).`,
    }, { quoted: m })
  }

  if (sub && !(action === 'dl' && command === 'cr')) {
    return conn.sendMessage(m.chat, {
      text: [
        '💡 *Comandos de Crunchy-automatic*',
        '',
        '✏️ *Ejemplos*',
        '• *.cr -dl*',
        '• *.cr -on 120363240729608322@g.us*',
        '• *.cr -off 120363240729608322@g.us*',
        '• *.cr -test GE00389708JAJP*',
        '• *.cr -requeue GE00389708JAJP*',
        '• *.cr -sync 20*',
        '',
        '📊 *Estado*',
        '• *.cr -dl* — estado y grupos',
        '',
        '⚙️ *Configuración*',
        '• *.cr -on [ID del grupo]* — activar la auto-descarga',
        '• *.cr -off [ID del grupo]* — desactivarla',
        '',
        '📥 *Descargas*',
        '• *.cr -test [ID]* — probar la descarga de un episodio',
        '• *.cr -requeue <ID>* — reencolar un episodio por ID',
        '• *.cr -sync [n]* — encolar los episodios no gestionados entre los últimos n (1-50, por defecto 20)',
      ].join('\n'),
    }, { quoted: m })
  }

  const status = await buildAutoDlStatus(m, conn)
  return conn.sendMessage(m.chat, { text: status }, { quoted: m })
}

handler.help = ['cr -dl', 'cr -on', 'cr -off', 'cr -test [id]', 'cr -requeue <id>', 'cr -sync [n]', 'crdl [on|off|clear|test [id]|requeue <id>|sync [n]]']
handler.tags = ['anime']
handler.command = /^(crdl|cr)$/i

export { enqueueAutoDl, processAutoDlQueueOnce, loadQueue, buildAutoDlFileName, parseSeasonText, resolveSeason, getCoverImage, buildAutoDlOptions, AUTO_DL_VARIANTS, downloadAndSendEpisode, formatTestStatus, formatAutoDlStatus }

if (!IS_TEST_CONTEXT) startAutoDlWorker()

export default handler
