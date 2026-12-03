// Crunchy-automatic.js — Auto-descarga de episodios nuevos de Crunchyroll.
//
// Cuando crunchyroll-notify avisa un episodio nuevo (y el aviso llegó a todos
// los grupos), este plugin lo encola, lo descarga con AniDL en segundo plano
// (uno a la vez), lo renombra con el romaji de AniList, lo envía a los grupos
// donde se activó con la misma caption, y borra el archivo para no llenar
// el disco.
//
// El notifier avisa a este plugin con globalThis.__crAutoDlEnqueue
// (registrado al cargar el plugin). Cola en tmp/cr-notify/crunchyroll-autodl.json.
// Comandos (solo dueño): crdl (estado), crdl on/off (activar o pausar en el
// grupo actual — al activar, el grupo también empieza a recibir el notifier),
// crdl clear (vaciar la cola).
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

const __dirname = dirname(fileURLToPath(import.meta.url))
const IS_TEST_CONTEXT = Boolean(process.env.NODE_TEST_CONTEXT)
const TMP_DIR = join(__dirname, '../../../tmp/cr-notify')
const CFG_PATH = join(TMP_DIR, 'crunchyroll-cfg.json')
const QUEUE_PATH = join(TMP_DIR, 'crunchyroll-autodl.json')

const WORKER_INTERVAL_MS = 20_000
const MAX_QUEUE = 50
const MAX_ATTEMPTS = 3
const MIN_FREE_BYTES = 2 * 1024 ** 3
const INLINE_VIDEO_MAX_BYTES = 64 * 1024 * 1024

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Estado global: sobrevive a recargas del plugin.
const runtime = globalThis.__crAutoDl ??= {
  queue: null, running: false, current: null, lastError: null,
  timer: null, started: false,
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
  try {
    if (!existsSync(TMP_DIR)) mkdirSync(TMP_DIR, { recursive: true })
    const tmp = `${CFG_PATH}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, JSON.stringify(cfg, null, 2))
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
  return `${num}${seasonPart} ${audio.flag} ${romaji} ${audio.label} -CR (1080p) [[𝗖𝗜𝗗]]${cleanExt}`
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

async function sendVideoToTargets(conn, filePath, caption, targetJids, maxBytes) {
  const stat = statSync(filePath)
  const fileName = basename(filePath)
  const ext = extname(fileName).toLowerCase()
  if (stat.size > maxBytes) {
    console.warn(`[Crunchy-automatic] ${fileName} (${fmtBytes(stat.size)}) supera el límite de ${fmtBytes(maxBytes)}; no se envía.`)
    return { sent: 0, skipped: true }
  }
  const mimetype = ext === '.mkv' ? 'video/x-matroska' : ext === '.mp4' ? 'video/mp4' : 'application/octet-stream'
  const inlineVideo = ext === '.mp4' && stat.size <= INLINE_VIDEO_MAX_BYTES
  let sent = 0
  for (const jid of targetJids) {
    try {
      if (inlineVideo) {
        await conn.sendMessage(jid, { video: { url: filePath }, mimetype, fileName, caption })
      } else {
        await conn.sendMessage(jid, {
          document: { stream: createReadStream(filePath) },
          mimetype, fileName, caption,
        })
      }
      sent++
    } catch (err) {
      console.error(`[Crunchy-automatic] Error enviando ${fileName} a ${jid}: ${err.message}`)
    }
  }
  return { sent, skipped: false }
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
    const setup = resolveAniDLSetup()
    if (!setup.ready || !setup.workDir || !setup.outputDir || !setup.executable) {
      console.warn('[Crunchy-automatic] AniDL no está listo; reintentando luego.')
      return { processed: false, reason: 'anidl_not_ready' }
    }

    try {
      const disk = statfsSync(setup.outputDir)
      const free = disk.bfree * disk.bsize
      if (free < MIN_FREE_BYTES) {
        console.warn(`[Crunchy-automatic] Disco bajo (${fmtBytes(free)} libres); pausando descargas.`)
        return { processed: false, reason: 'low_disk' }
      }
    } catch {}

    const ep = item.episode
    const dub = normalizeDubLanguage(ep.audioLocale || 'ja-JP')
    const options = parseOptions('mp4 -q 1080p', { dubLanguage: dub })
    const argv = buildCommand(setup.executable, item.episodeId, options)
    console.log(`[Crunchy-automatic] Descargando ${ep.series || ''} Ep ${ep.epNum ?? ''} (${item.episodeId}, audio ${dub})...`)

    const runner = globalThis.__crAutoDlRunner || runAniDLDownload
    const result = await runner({
      executable: setup.executable,
      argv,
      workDir: setup.workDir,
      outputDir: setup.outputDir,
      timeoutMs: (setup.timeoutSeconds || 10800) * 1000,
      onProgress: (progress) => { runtime.current.progress = progress },
    })

    if (!result?.videos?.length) {
      throw new Error('AniDL no generó ningún video.')
    }

    const maxBytes = (setup.maxMb || 1950) * 1024 * 1024
    let sentAny = false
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
      let sendResult
      try {
        sendResult = await sendVideoToTargets(conn, renamedPath, item.caption, targetJids, maxBytes)
      } catch (err) {
        console.error(`[Crunchy-automatic] Error enviando ${renamedPath}: ${err.message}`)
        sendResult = { sent: 0, skipped: false }
      }
      if (sendResult.sent > 0) sentAny = true
      try { unlinkSync(renamedPath) } catch {}
    }

    if (!sentAny) throw new Error('No se pudo enviar el video a ningún grupo.')
    queue.shift()
    saveQueue()
    console.log(`[Crunchy-automatic] Enviado y limpiado ${item.episodeId}.`)
    return { processed: true, episodeId: item.episodeId }
  } catch (err) {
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
}

// Registro para crunchyroll-notify: lo llama al entregar un aviso completo.
globalThis.__crAutoDlEnqueue = enqueueAutoDl

async function handler(m, { conn, command, args, isOwner }) {
  if (command !== 'crdl') return
  if (!isOwner) return conn.sendMessage(m.chat, { text: '⛔ Solo el dueño.' }, { quoted: m })

  const sub = String(args[0] || '').trim().toLowerCase()
  const isGroup = typeof m.chat === 'string' && m.chat.endsWith('@g.us')
  if (sub === 'on' || sub === 'off') {
    const cfg = loadCfg()
    if (isGroup) {
      // Activación por grupo: el grupo recibe las descargas y, al activar,
      // también empieza a recibir el notifier (crset automático).
      if (sub === 'on') {
        if (!cfg.autoDlJids.includes(m.chat)) cfg.autoDlJids.push(m.chat)
        if (!cfg.targetJids.includes(m.chat)) cfg.targetJids.push(m.chat)
      } else {
        cfg.autoDlJids = cfg.autoDlJids.filter(j => j !== m.chat)
      }
      saveCfg(cfg)
      return conn.sendMessage(m.chat, {
        text: sub === 'on'
          ? `📥 Auto-descarga en este grupo: *ON ✅*\n\nEl grupo también empezó a recibir el notifier de Crunchyroll.`
          : `📥 Auto-descarga en este grupo: *OFF ⏸️*\n\nEl notifier sigue activo en el grupo (usa *.crrem* para quitarlo).`,
      }, { quoted: m })
    }
    cfg.autoDl = sub === 'on'
    saveCfg(cfg)
    return conn.sendMessage(m.chat, { text: `📥 Auto-descarga global: *${cfg.autoDl ? 'ON ✅' : 'OFF ⏸️'}*` }, { quoted: m })
  }
  if (sub === 'clear') {
    const queue = loadQueue()
    const n = queue.length
    runtime.queue = []
    saveQueue()
    return conn.sendMessage(m.chat, { text: `🗑 Cola de auto-descarga vaciada (${n} episodio(s) descartados).` }, { quoted: m })
  }
  if (sub) {
    return conn.sendMessage(m.chat, { text: '💡 Uso: *.crdl* (estado), *.crdl on*, *.crdl off*, *.crdl clear*' }, { quoted: m })
  }

  const cfg = loadCfg()
  const queue = loadQueue()
  const current = runtime.current
  const groupOn = isGroup ? (cfg.autoDlJids || []).includes(m.chat) : null
  const lines = [
    '📥 *Crunchy-automatic*',
    '',
    isGroup
      ? `Este grupo: *${groupOn ? 'ON ✅' : 'OFF ⏸️'}*`
      : `Estado global: *${cfg.autoDl === false ? 'OFF ⏸️' : 'ON ✅'}*`,
    `Cola: *${queue.length}* episodio(s)`,
    current
      ? `Descargando: *${current.series || current.episodeId}* (${Math.round((Date.now() - current.startedAt) / 1000)}s${current.progress?.percent != null ? `, ${current.progress.percent}%` : ''})`
      : 'Descargando: _ninguno_',
    runtime.lastError ? `⚠️ Último error: ${runtime.lastError}` : '',
    '',
    `Grupos con auto-descarga: *${(cfg.autoDlJids || []).length}*`,
  ].filter(Boolean)
  if (queue.length) {
    lines.push('', '⏳ En cola:')
    for (const item of queue.slice(0, 5)) {
      lines.push(`• ${item.episode?.series || ''} Ep ${item.episode?.epNum ?? ''} (${item.episodeId}) — intento ${item.attempts || 0}/${MAX_ATTEMPTS}`)
    }
    if (queue.length > 5) lines.push(`• …y ${queue.length - 5} más`)
  }
  return conn.sendMessage(m.chat, { text: lines.join('\n') }, { quoted: m })
}

handler.help = ['crdl [on|off|clear]']
handler.tags = ['anime']
handler.command = /^(crdl)$/i

// Exportados para pruebas locales (el cargador solo usa el default).
export { enqueueAutoDl, processAutoDlQueueOnce, loadQueue, buildAutoDlFileName, parseSeasonText, resolveSeason }

if (!IS_TEST_CONTEXT) startAutoDlWorker()

export default handler
