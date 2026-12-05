// Crunchy-automatic.js — Auto-descarga de episodios nuevos de Crunchyroll.
//
// Este plugin sondea episodios nuevos por su cuenta, los encola, los descarga
// con AniDL, renombra con el romaji de AniList y distribuye solo a sus grupos
// de auto-descarga. No envía avisos ni modifica los destinos del notifier.
//
// Estado propio en tmp/cr-auto; las preferencias antiguas se migran al leerlas.
// Comandos (solo dueño): cr -dl (estado, cola y grupos; el primero es central),
// cr -on/-off (agregar o quitar el grupo actual), cr -test [ID] (prueba manual).
// crdl [on|off|clear|test] se mantiene como compatibilidad con el comando anterior.
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, statfsSync, unlinkSync, writeFileSync } from 'fs'
import { join, dirname, basename, extname } from 'path'
import { fileURLToPath } from 'url'
import {
  parseOptions,
  buildCommand,
  normalizeDubLanguage,
  resolveAniDLSetup,
  runAniDLDownload,
} from '../../../src/rikka-support/libraries/anidl.js'
import { getLatestEpisodes } from '../../../src/rikka-support/libraries/crunchyroll-service.js'
import jpegThumbnail from '../../../src/rikka-support/libraries/jpeg-thumbnail.cjs'
import axios from 'axios'
import https from 'https'

const __dirname = dirname(fileURLToPath(import.meta.url))
const IS_TEST_CONTEXT = Boolean(process.env.NODE_TEST_CONTEXT)
const TMP_DIR = join(__dirname, '../../../tmp/cr-auto')
const LEGACY_TMP_DIR = join(__dirname, '../../../tmp/cr-notify')
const CFG_PATH = join(TMP_DIR, 'crunchyroll-autodl-cfg.json')
const LEGACY_CFG_PATH = join(LEGACY_TMP_DIR, 'crunchyroll-cfg.json')
const QUEUE_PATH = join(TMP_DIR, 'crunchyroll-autodl.json')
const LEGACY_QUEUE_PATH = join(LEGACY_TMP_DIR, 'crunchyroll-autodl.json')
const SEEN_PATH = join(TMP_DIR, 'crunchyroll-autodl-seen.json')
const LEGACY_SEEN_PATH = join(LEGACY_TMP_DIR, 'crunchyroll-autodl-seen.json')

const WORKER_INTERVAL_MS = 20_000
const AUTO_DL_POLL_MS = Math.max(60_000, Number(process.env.CR_AUTODL_INTERVAL_MS) || 5 * 60_000)
const MAX_QUEUE = 50
const MAX_ATTEMPTS = 3
const MAX_SEEN_EPISODES = 1000
const MIN_FREE_BYTES = 2 * 1024 ** 3
const INLINE_VIDEO_MAX_BYTES = 64 * 1024 * 1024

// Estado global: sobrevive a recargas del plugin.
const runtime = globalThis.__crAutoDl ??= {
  queue: null, running: false, current: null, lastError: null,
  timer: null, pollTimer: null, pollRunning: false, started: false,
}

function loadCfg() {
  try {
    const cfg = JSON.parse(readFileSync(CFG_PATH, 'utf-8'))
    if (!Array.isArray(cfg.autoDlJids)) cfg.autoDlJids = []
    return cfg
  } catch {
    // Migración única desde el archivo compartido anterior, sin copiar tokens.
    try {
      const oldCfg = JSON.parse(readFileSync(LEGACY_CFG_PATH, 'utf-8'))
      const cfg = {
        autoDlJids: Array.isArray(oldCfg.autoDlJids) ? oldCfg.autoDlJids : [],
        ...(typeof oldCfg.autoDl === 'boolean' ? { autoDl: oldCfg.autoDl } : {}),
      }
      saveCfg(cfg)
      return cfg
    } catch { return { autoDlJids: [] } }
  }
}
function saveCfg(cfg) {
  try {
    if (!existsSync(TMP_DIR)) mkdirSync(TMP_DIR, { recursive: true })
    const tmp = `${CFG_PATH}.tmp-${process.pid}-${Date.now()}`
    const ownCfg = {
      autoDlJids: normalizeGroupList(cfg.autoDlJids),
      ...(typeof cfg.autoDl === 'boolean' ? { autoDl: cfg.autoDl } : {}),
    }
    writeFileSync(tmp, JSON.stringify(ownCfg, null, 2), { mode: 0o600 })
    renameSync(tmp, CFG_PATH)
  } catch {}
}

function loadQueue() {
  if (runtime.queue) return runtime.queue
  try {
    const data = JSON.parse(readFileSync(QUEUE_PATH, 'utf-8'))
    runtime.queue = Array.isArray(data) ? data : []
  } catch {
    try {
      const legacy = JSON.parse(readFileSync(LEGACY_QUEUE_PATH, 'utf-8'))
      runtime.queue = Array.isArray(legacy) ? legacy : []
      if (runtime.queue.length) saveQueue()
    } catch { runtime.queue = [] }
  }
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
  } catch {
    try {
      const legacy = JSON.parse(readFileSync(LEGACY_SEEN_PATH, 'utf-8'))
      if (!Array.isArray(legacy)) return null
      const ids = legacy.filter(id => typeof id === 'string')
      saveAutoDlSeen(ids)
      return ids
    } catch { return null }
  }
}
function saveAutoDlSeen(ids) {
  try {
    if (!existsSync(TMP_DIR)) mkdirSync(TMP_DIR, { recursive: true })
    const tmp = `${SEEN_PATH}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, JSON.stringify([...new Set(ids)].slice(0, MAX_SEEN_EPISODES)))
    renameSync(tmp, SEEN_PATH)
  } catch {}
}
function buildAutoDlCaption(ep) {
  const title = ep?.epTitle ? ` — ${ep.epTitle}` : ''
  return `📺 *${ep?.series || 'Crunchyroll'}*\n🎬 Episodio ${ep?.epNum ?? '—'}${title}\n${ep?.link || ''}`
}

async function pollAutoDlEpisodes() {
  if (runtime.pollRunning) return { skipped: 'running' }
  if (!normalizeGroupList(loadCfg().autoDlJids).length) return { skipped: 'no_targets' }
  runtime.pollRunning = true
  try {
    const episodes = await getLatestEpisodes(50)
    const valid = Array.isArray(episodes) ? episodes.filter(ep => ep?.id) : []
    const currentIds = valid.map(ep => String(ep.id))
    const seen = loadAutoDlSeen()
    if (seen === null) {
      // Primer sondeo: establece referencia sin encolar de golpe el catálogo.
      saveAutoDlSeen(currentIds)
      return { seeded: currentIds.length }
    }
    const seenSet = new Set(seen)
    const fresh = valid.filter(ep => !seenSet.has(String(ep.id)))
      .sort((a, b) => (Date.parse(a.airTime || '') || 0) - (Date.parse(b.airTime || '') || 0))
    const accepted = []
    for (const ep of fresh) {
      const added = enqueueAutoDl({ type: 'episode', key: `ep:${ep.id}`, episode: ep }, buildAutoDlCaption(ep))
      if (added || loadQueue().some(item => item.episodeId === ep.id)) accepted.push(String(ep.id))
    }
    // Si la cola está llena, conservar IDs no aceptados para reintentarlos.
    const acceptedSet = new Set(accepted)
    const nextSeen = [...currentIds.filter(id => seenSet.has(id) || acceptedSet.has(id)), ...seen]
    saveAutoDlSeen(nextSeen)
    return { discovered: fresh.length, queued: accepted.length }
  } catch (err) {
    console.error(`[Crunchy-automatic] Error consultando episodios nuevos: ${err?.message || err}`)
    return { error: String(err?.message || err) }
  } finally {
    runtime.pollRunning = false
  }
}

function getAutoDlConn() {
  for (const candidate of [global.conn, global.crConn]) {
    if (candidate && typeof candidate.sendMessage === 'function') return candidate
  }
  return null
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

function enqueueAutoDl(notification, caption) {
  if (!notification || notification.type !== 'episode') return false
  const cfg = loadCfg()
  if (cfg.autoDl === false) return false
  const ep = notification.episode
  if (!ep?.id) return false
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
    caption: typeof caption === 'string' ? caption : '',
    enqueuedAt: Date.now(),
    attempts: 0,
    lastError: null,
  })
  saveQueue()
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

async function sendVideoToTargets(conn, filePath, caption, targetJids, maxBytes, coverImage = null, videoThumbnail = null) {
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
  // Miniatura del propio video (primer fotograma, como los demás comandos
  // de descarga del bot); la portada va aparte, no aquí.
  const thumb = Buffer.isBuffer(videoThumbnail) && videoThumbnail.length ? { jpegThumbnail: videoThumbnail } : {}
  let sent = 0
  for (const jid of targetJids) {
    try {
      // La portada va como mensaje de imagen aparte, antes del video.
      if (hasCover) {
        try {
          await conn.sendMessage(jid, { image: coverImage })
        } catch (err) {
          console.error(`[Crunchy-automatic] Error enviando la portada a ${jid}: ${err.message}`)
        }
      }
      if (inlineVideo) {
        await conn.sendMessage(jid, { video: { url: filePath }, mimetype, fileName, caption, ...thumb })
      } else {
        await conn.sendMessage(jid, {
          document: { stream: createReadStream(filePath) },
          mimetype, fileName, caption, ...thumb,
        })
      }
      sent++
    } catch (err) {
      console.error(`[Crunchy-automatic] Error enviando ${fileName} a ${jid}: ${err.message}`)
    }
  }
  return { sent, skipped: false }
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
async function downloadAndSendEpisode({ conn, ep, episodeId, targetJids, caption, onProgress }) {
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

  if (!result?.videos?.length) {
    throw new Error('AniDL no generó ningún video.')
  }

  const maxBytes = (setup.maxMb || 1950) * 1024 * 1024
  const coverImage = await getCoverImage(ep)
  let sentAny = false
  let fileName = ''
  for (const filePath of result.videos) {
    // Renombra con el romaji de AniList antes de enviar.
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
      sendResult = await sendVideoToTargets(conn, renamedPath, caption, targetJids, maxBytes, coverImage, videoThumbnail)
    } catch (err) {
      console.error(`[Crunchy-automatic] Error enviando ${renamedPath}: ${err.message}`)
      sendResult = { sent: 0, skipped: false }
    }
    if (sendResult.sent > 0) sentAny = true
    try { unlinkSync(renamedPath) } catch {}
  }

  if (!sentAny) throw new Error('No se pudo enviar el video a ningún grupo.')
  console.log(`[Crunchy-automatic] Enviado y limpiado ${episodeId}.`)
  return { fileName }
}

async function processAutoDlQueueOnce() {
  if (runtime.running) return { processed: false, reason: 'running' }
  const queue = loadQueue()
  if (!queue.length) return { processed: false, reason: 'empty' }
  const conn = getAutoDlConn()
  if (!conn) return { processed: false, reason: 'disconnected' }
  // Solo los grupos donde se activó con `crdl on` reciben las descargas.
  const targetJids = (loadCfg().autoDlJids || []).filter(Boolean)
  if (!targetJids.length) return { processed: false, reason: 'no_targets' }

  const item = queue[0]
  runtime.running = true
  runtime.current = { episodeId: item.episodeId, series: item.episode?.series || '', startedAt: Date.now(), progress: null }
  try {
    await downloadAndSendEpisode({
      conn,
      ep: item.episode,
      episodeId: item.episodeId,
      targetJids,
      caption: item.caption,
      onProgress: (progress) => { runtime.current.progress = progress },
    })
    queue.shift()
    saveQueue()
    return { processed: true, episodeId: item.episodeId }
  } catch (err) {
    // Setup/disco: transitorio, no gasta intentos.
    if (err?.code === 'LOW_DISK' || err?.code === 'NOT_READY') {
      return { processed: false, reason: err.code === 'LOW_DISK' ? 'low_disk' : 'anidl_not_ready' }
    }
    item.attempts = (item.attempts || 0) + 1
    item.lastError = String(err?.message || err).slice(0, 300)
    runtime.lastError = item.lastError
    console.error(`[Crunchy-automatic] Falló ${item.episodeId} (intento ${item.attempts}/${MAX_ATTEMPTS}): ${item.lastError}`)
    if (item.attempts >= MAX_ATTEMPTS) {
      queue.shift()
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
  const tick = async () => {
    try { await processAutoDlQueueOnce() } catch (err) {
      console.error(`[Crunchy-automatic] Worker: ${err?.message || err}`)
    } finally {
      if (runtime.started) {
        runtime.timer = setTimeout(tick, WORKER_INTERVAL_MS)
        runtime.timer.unref?.()
      }
    }
  }
  runtime.timer = setTimeout(tick, WORKER_INTERVAL_MS)
  runtime.timer.unref?.()

  const poll = async () => {
    try { await pollAutoDlEpisodes() } finally {
      if (runtime.started) {
        runtime.pollTimer = setTimeout(poll, AUTO_DL_POLL_MS)
        runtime.pollTimer.unref?.()
      }
    }
  }
  runtime.pollTimer = setTimeout(poll, 1_000)
  runtime.pollTimer.unref?.()
}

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

async function handler(m, { conn, command, args, isOwner }) {
  if (command !== 'crdl' && command !== 'cr') return
  if (!isOwner) return conn.sendMessage(m.chat, { text: '⛔ Solo el dueño.' }, { quoted: m })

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
      if (rawId) {
        const list = await getLatestEpisodes(50)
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
    runtime.current = { episodeId: ep.id, series: ep.series || '', startedAt: Date.now(), progress: null }
    global.anidlRuntime ??= { activeJob: null }
    const testJob = { target: { id: ep.id }, startedAt: Date.now(), chat: m.chat, sender: m.sender }
    global.anidlRuntime.activeJob = testJob
    try {
      const { fileName } = await downloadAndSendEpisode({
        conn,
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
        cfg.autoDl = true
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
    runtime.queue = []
    saveQueue()
    return conn.sendMessage(m.chat, { text: `🗑 Cola de auto-descarga vaciada (${n} episodio(s) descartados).` }, { quoted: m })
  }
  if (sub && !(action === 'dl' && command === 'cr')) {
    return conn.sendMessage(m.chat, { text: '💡 Comandos: *.cr -dl* (estado y grupos), *.cr -on*, *.cr -off*, *.cr -test [ID]*.' }, { quoted: m })
  }

  const cfg = loadCfg()
  const queue = loadQueue()
  const autoDlJids = getAutoDlTargets(cfg)
  const current = runtime.current
  const groupOn = isGroup ? autoDlJids.includes(groupJid) : null
  const central = autoDlJids[0] || ''
  const lines = [
    '📥 *Crunchy-automatic*',
    '',
    `Sondeo independiente: cada *${Math.round(AUTO_DL_POLL_MS / 60_000)} min*`,
    isGroup
      ? `Este grupo: *${groupOn ? 'ON ✅' : 'OFF ⏸️'}*`
      : `Estado global: *${cfg.autoDl === false ? 'OFF ⏸️' : 'ON ✅'}*`,
    `Cola: *${queue.length}* episodio(s)`,
    current
      ? `Descargando: *${current.series || current.episodeId}* (${Math.round((Date.now() - current.startedAt) / 1000)}s${current.progress?.percent != null ? `, ${current.progress.percent}%` : ''})`
      : 'Descargando: _ninguno_',
    runtime.lastError ? `⚠️ Último error: ${runtime.lastError}` : '',
    '',
    `Grupos con auto-descarga: *${autoDlJids.length}*`,
    central ? `Grupo central (primero): \`${central}\`` : 'Grupo central: _sin configurar — usa /cr -on dentro de un grupo_',
  ].filter(Boolean)
  if (autoDlJids.length) {
    lines.push('', '📨 Destinos en orden:')
    autoDlJids.forEach((jid, index) => lines.push(`${index === 0 ? '🏠 Central' : `${index}. Destino`}: \`${jid}\``))
  }
  if (queue.length) {
    lines.push('', '⏳ En cola:')
    for (const item of queue.slice(0, 5)) {
      lines.push(`• ${item.episode?.series || ''} Ep ${item.episode?.epNum ?? ''} (${item.episodeId}) — intento ${item.attempts || 0}/${MAX_ATTEMPTS}`)
    }
    if (queue.length > 5) lines.push(`• …y ${queue.length - 5} más`)
  }
  return conn.sendMessage(m.chat, { text: lines.join('\n') }, { quoted: m })
}

handler.help = ['cr -dl', 'cr -on', 'cr -off', 'cr -test [id]', 'crdl [on|off|clear|test [id]]']
handler.tags = ['anime']
handler.command = /^(crdl|cr)$/i

// Exportados para pruebas locales (el cargador solo usa el default).
export { enqueueAutoDl, pollAutoDlEpisodes, processAutoDlQueueOnce, loadQueue, buildAutoDlFileName, parseSeasonText, resolveSeason, getCoverImage, buildAutoDlOptions }

if (!IS_TEST_CONTEXT) startAutoDlWorker()

export default handler
