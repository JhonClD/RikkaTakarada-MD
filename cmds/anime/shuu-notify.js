// cmds/anime/shuu-notify.js — Notificador de nuevos episodios (Shuu)
// Molde: re-notify.js / jl-notify.js (comandos shuu-*, cola, vistos,
// central dinámico con reenvío como tio-notify, imagen del episodio
// primero con portada MAL/AniList de respaldo, caption en el formato
// de CID (❀ título / ✰ capítulo con nombre en español / ᗢ tipo /
// ❒ resolución / ❍ audio(s) / ⊞ sub(s), como re-notify),
// documento MKV renombrado [[𝗖𝗜𝗗]] con (1080p), orden viejo→nuevo,
// intervalo x3 de madrugada, aviso al owner tras 5 revisiones fallidas).
//
// Shuu (verificado 2026-12-20): https://api.shuu.tv
// - GET /api/anime/recently-added?status=releasing&days=14 → animes en
//   emisión con actividad reciente: id, slug, title, anilist_id,
//   latest_episode, last_added_at, latest_thumbnail.
// - GET /api/anime/<id>/episodes → episodios con versions[] por idioma de
//   audio (ja, es-419, es-ES, en, …), subtitles (es_419, es_es, …),
//   thumbnail y title del capítulo. El subtitulado llega al día y el
//   audio latino/castellano semanas después: son eventos distintos.
// - POST /api/stream/token {versionId, animeId} → token anónimo y
//   signedUrl HLS multi-pista sin cifrar (stream.shuu.tv): video
//   1080/720/480, audios por idioma y subs VTT por idioma.
// - Descarga: ffmpeg copia el 1080p + audios japonés/latino/castellano
//   (inglés solo si no hay ninguno de esos) + subs es-419/es-ES a MKV.
// - Central dinámico como tioanime-notify: el primer grupo activado con
//   /shuu-start es el central; se descarga y publica solo ahí y la
//   tarjeta y el documento se reenvían a los demás grupos activados.
//   Con JID, /shuu-start <id_grupo> activa ese grupo desde cualquier
//   chat, como tio-notify: el primero es el central y los siguientes
//   reciben reenviado; la confirmación va solo al central. Igual
//   /shuu-stop <id_grupo>.
// - /shuu-all <nombre|id>: manda todos los capítulos de un anime (p.
//   ej. uno finalizado) en orden, de a uno, reutilizando la misma
//   descarga/envío. Cola propia que cede el turno al notificador de
//   nuevos entre capítulo y capítulo; salta solo lo registrado como
//   enviado a ESE chat en shuu_all_sent.json (ahí también anota el
//   notificador cada entrega real por grupo; los vistos del
//   notificador NO cuentan: incluyen la base sembrada al activar,
//   capítulos que nunca llegaron al grupo). Sin marcar vistos del
//   notificador (la detección de nuevos no se toca).
//   /shuu-all stop cancela, /shuu-all status
//   muestra el avance. Solo manda la tarjeta inicial de temporada
//   (con sinopsis) y luego los documentos, sin tarjeta por capítulo
//   (orden de CID 2026-12-23). Reparto ACTIVADO por orden de CID
//   (2026-12-24, «Activa para distribuir a los demás grupos»): desde
//   el central, modo «central primero, luego reenvía» — descarga y
//   envía TODOS los capítulos ahí primero y al terminar reenvía
//   portada + documentos a cada receptor sin volver a descargar.
//   Fuera del central sigue solo al chat invocante.
//   El registro de enviados es por grupo, así re-ejecutar no duplica.

import { generateForwardMessageContent, generateWAMessageFromContent, getDevice } from 'baileys'
import fs from 'node:fs'
import path from 'node:path'
import fsp from 'node:fs/promises'
import { DATA_DIR, TEMP_VIDEOS_DIR } from '../../src/funcion/paths.js'
import jpegThumbnailLibrary from '../../src/libraries/jpeg-thumbnail.cjs'
import { execFile } from 'node:child_process'
import googleTranslatePkg from '@vitalets/google-translate-api'
const { translate: googleTranslate } = googleTranslatePkg

const SHUU_URL = 'https://api.shuu.tv'
const ANILIST_URL = 'https://graphql.anilist.co'
const SOURCE_LABEL = 'Shuu'
const OWNER_JID = '51925092348@s.whatsapp.net'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36'

const HTTP_TIMEOUT_MS = 18_000
const DL_TIMEOUT_MS = 3 * 60 * 60 * 1000
const CHECK_INTERVAL_DEFAULT = 3 // minutos
const QUEUE_DELAY_MS = 90_000
const MAX_SEEN_PER_CHAT = 2000
const MAX_REQUEUES = 2
// Si un episodio detectado falla al descargar/enviar, no se reencola en
// cada revisión: se reintenta pasadas 6 h (la marca del anime tampoco
// avanza mientras siga sin enviarse, así no se pierde).
const FALLO_COOLDOWN_MS = 6 * 60 * 60 * 1000
const MIN_VALID_BYTES = 256 * 1024
const COVER_CACHE_MAX = 300
const COVER_NEGATIVE_TTL_MS = 6 * 60 * 60 * 1000
const TRANSIENT_SEND_ERROR_RE = /connection closed|stream errored|timed out|econnreset|socket hang up|precondition required|etimedout|epipe/i
const IS_TEST_RUN = process.env.SHUU_NOTIFY_TEST === '1'

const DB_DIR = DATA_DIR
if (!IS_TEST_RUN && !fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true })
const SEEN_FILE = path.join(DB_DIR, 'shuu_seen.json')
const STATE_FILE = path.join(DB_DIR, 'shuu_state.json')
// Enviados por /shuu-all, aparte de los vistos del notificador para
// no interferir con la detección de episodios nuevos.
const ALL_SENT_FILE = path.join(DB_DIR, 'shuu_all_sent.json')

// ─── Estado global persistente entre recargas ─────────────────────────────────

global.shuuActiveChats = global.shuuActiveChats || new Map()
global.shuuEpisodeQueue = global.shuuEpisodeQueue || []
global.shuuQueueRunning = global.shuuQueueRunning || false
global.shuuConn = global.shuuConn || null
global.shuuQueuedIds = global.shuuQueuedIds || new Set()
global.shuuCheckingChats = global.shuuCheckingChats || new Set()
global.shuuCentralTimer = global.shuuCentralTimer || null
global.shuuCentralTimerInterval = global.shuuCentralTimerInterval || 0
global.shuuCoverCache = global.shuuCoverCache || new Map()
global.shuuCoverNegTime = global.shuuCoverNegTime || new Map()
global.shuuCurrentJob = global.shuuCurrentJob || null
global.shuuLastCheckAt = global.shuuLastCheckAt || 0
global.shuuLastSent = global.shuuLastSent || null
global.shuuLastError = global.shuuLastError || null
global.shuuFailStreak = global.shuuFailStreak || 0
global.shuuAllJobs = global.shuuAllJobs || new Map() // chat -> job /shuu-all
global.shuuAllSending = global.shuuAllSending || false
global.shuuFormatCache = global.shuuFormatCache || new Map()
global.shuuEpisodeTitleEsCache = global.shuuEpisodeTitleEsCache || new Map()
global.shuuSynopsisEsCache = global.shuuSynopsisEsCache || new Map()
global.shuuEstrenoCache = global.shuuEstrenoCache || new Map()
global.shuuTotalCache = global.shuuTotalCache || new Map() // animeId -> episodesTotal
global.shuuCrDubCache = global.shuuCrDubCache || new Map() // crunchyrollId -> {exp, value}
global.shuuCrToken = global.shuuCrToken || { token: null, exp: 0 }

// ─── Utilidades base ──────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const zeroPad = (n) => String(Number(n) || 0).padStart(2, '0')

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

function cleanTitle(titulo, epNum) {
  return String(titulo || '')
    .replace(new RegExp(`^\\s*(?:episodio|cap[ií]tulo|capitulo)\\s*0?${Number(epNum)}\\s*[-–—:]?\\s*`, 'i'), '')
    .replace(/\s*(?:(?:\d+|VIII|VII|VI|IX|IV|V|III|II|X|I)(?:st|nd|rd|th|ª|º)?\s*)?(?:temporada|season)\s*[-_: ]*\s*(?:\d+|VIII|VII|VI|IX|IV|V|III|II|X|I)?/ig, '')
    .replace(/\s*\b(?:S|T)\s*(?:\d+|VIII|VII|VI|IX|IV|V|III|II|X|I)\b/ig, '')
    .replace(/\s*\(\s*(?:720p|1080p|sin censura)\s*\)/ig, '')
    .replace(/\s+/g, ' ')
    .trim()
}

// Capítulo final (número == total conocido de la temporada): el
// documento se renombra «12 Final <título>...» (orden de CID
// 2026-12-24). Sin total conocido, sin marca. Solo el nombre del
// documento: caption y tarjeta no cambian.
export function buildFileName(titulo, epNum, slug = '', season = 1, episodesTotal = null) {
  const seasonNum = Number(season) > 1 ? Number(season) : getSeasonNumber(titulo, slug)
  const seasonLabel = seasonNum > 1 ? `T${seasonNum} ` : ''
  const total = Number(episodesTotal)
  const finalLabel = total > 0 && Number(epNum) === total ? 'Final ' : ''
  const title = cleanTitle(titulo || slug.replace(/[-_]+/g, ' '), epNum)
  return `${zeroPad(epNum)} ${finalLabel}${seasonLabel}${safeFile(title)} (1080p) [[𝗖𝗜𝗗]].mkv`
}

// Socket vivo + envío con reintentos (mismo criterio que re-notify).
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
  if (socketSirve(global.shuuConn)) return global.shuuConn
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

// Reenvío manual del mensaje ya publicado en el central, como
// tioanime-notify/re-notify: generateForwardMessageContent (false = sin
// marca «Reenviado») + relayMessage, sin volver a subir el archivo.
async function reenviarConReintento(chatId, mensajeCentral) {
  if (!mensajeCentral) throw new Error('No hay mensaje central para reenviar')
  let ultimoError = null
  for (let i = 0; i < REINTENTO_ESPERAS_MS.length; i++) {
    if (i > 0) await sleep(REINTENTO_ESPERAS_MS[i])
    const live = socketVivo()
    if (!live) {
      ultimoError = new Error('Connection Closed')
      continue
    }
    if (typeof live.relayMessage !== 'function') throw new Error('FORWARD_UNAVAILABLE')
    try {
      const forwarded = generateForwardMessageContent(mensajeCentral, false)
      const userJid = live.user?.jid || live.user?.id
      if (!userJid) throw new Error('FORWARD_UNAVAILABLE')
      const waMsg = generateWAMessageFromContent(chatId, forwarded, { userJid })
      await live.relayMessage(chatId, waMsg.message, { messageId: waMsg.key.id })
      return waMsg
    } catch (err) {
      ultimoError = err instanceof Error ? err : new Error(String(err))
      if (!ES_ERROR_CONEXION.test(ultimoError.message)) throw ultimoError
    }
  }
  throw ultimoError || new Error('Connection Closed')
}

// Entrega una parte (tarjeta/documento) a un grupo: envío directo solo
// al central y reenvío manual a los demás, como tio-notify.
async function entregarParteA(centralChatId, chatId, contenido, estadoParte) {
  if (estadoParte.entregados.has(chatId)) return null
  try {
    if (chatId === centralChatId) {
      if (!estadoParte.centralMsg) {
        estadoParte.centralMsg = await enviarConReintento(chatId, contenido)
      }
    } else if (estadoParte.centralMsg) {
      try {
        await reenviarConReintento(chatId, estadoParte.centralMsg)
      } catch (err) {
        if (ES_ERROR_CONEXION.test(err.message)) throw err
        console.warn(`[shuu-notify] Reenvío central no disponible para ${chatId}; envío directo: ${err.message}`)
        await enviarConReintento(chatId, contenido)
      }
    } else {
      await enviarConReintento(chatId, contenido)
    }
    estadoParte.entregados.add(chatId)
    return null
  } catch (err) {
    return { chatId, err }
  }
}

async function entregarParte(recipients, contenido, estadoParte) {
  const centralChatId = recipients[0]
  const fallidos = []
  for (const chatId of recipients) {
    const fallo = await entregarParteA(centralChatId, chatId, contenido, estadoParte)
    if (fallo) {
      fallidos.push(fallo)
      if (chatId === centralChatId) break
    }
  }
  return fallidos
}

// ─── HTTP ─────────────────────────────────────────────────────────────────────

async function httpGet(url, { timeout = HTTP_TIMEOUT_MS, responseType = 'text', headers = {}, method = 'GET', body = null } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      'user-agent': UA,
      'accept-language': 'es-419,es;q=0.9,en;q=0.8',
      ...headers,
    },
    body,
    signal: AbortSignal.timeout(timeout),
    redirect: 'follow',
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} en ${url}`)
  if (responseType === 'buffer') return Buffer.from(await res.arrayBuffer())
  if (responseType === 'json') return res.json()
  return res.text()
}

// ─── Estado y vistos ──────────────────────────────────────────────────────────
// state: { __config: {intervalMin}, __anime: {id: last_added_at}, chatId: {...} }
// El orden de claves de los chats es el orden de activación: el primer
// grupo @g.us es el central, como en tio-notify/re-notify.

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (_) { return fallback }
}

function saveJson(file, data) {
  try {
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(data))
    fs.renameSync(tmp, file)
  } catch (_) {}
}

const loadSeen = () => loadJson(SEEN_FILE, {})
const saveSeen = (seen) => saveJson(SEEN_FILE, seen)
const loadState = () => loadJson(STATE_FILE, {})
const saveState = (state) => saveJson(STATE_FILE, state)

// Fallos de envío por episodio (state.__fallos: id → {n, at}), para
// reintentar con enfriamiento en vez de perder el episodio o reencolarlo
// en cada revisión. Tras 4 tandas fallidas se descarta (pasa a vistos)
// para no avisar del mismo error para siempre.
const MAX_FALLOS = 4
function registrarFallo(ep) {
  const state = loadState()
  const fallos = { ...(state.__fallos || {}) }
  const previo = fallos[ep.id]
  const n = (typeof previo === 'object' ? Number(previo?.n) || 0 : 0) + 1
  fallos[ep.id] = { n, at: Date.now() }
  for (const [id, f] of Object.entries(fallos)) {
    if (Date.now() - Number(typeof f === 'object' ? f?.at : f) > 7 * 24 * 60 * 60 * 1000) delete fallos[id]
  }
  state.__fallos = fallos
  saveState(state)
  if (n >= MAX_FALLOS) {
    const seenKey = getCentralChatId()
    if (seenKey) {
      const { seen, ids } = seenDelCentral(seenKey)
      for (const id of ep.ids) if (!ids.includes(id)) ids.push(id)
      seen[seenKey] = ids.slice(-MAX_SEEN_PER_CHAT)
      saveSeen(seen)
    }
    limpiarFallo(ep.id)
    console.warn(`[shuu-notify] ${new Date().toISOString()} Descartado tras ${n} fallos: ${ep.titulo} ep ${ep.epNum}`)
  }
}

function limpiarFallo(epId) {
  const state = loadState()
  if (!state.__fallos?.[epId]) return
  delete state.__fallos[epId]
  saveState(state)
}

function getRecipientChatIds(state = loadState()) {
  return Object.keys(state).filter((id) => id.endsWith('@g.us'))
}

function getCentralChatId(state = loadState()) {
  return getRecipientChatIds(state)[0] || null
}

function getIntervalMin(state = loadState()) {
  const fromConfig = Number(state.__config?.intervalMin)
  if (Number.isFinite(fromConfig) && fromConfig >= 1 && fromConfig <= 60) return fromConfig
  const central = getCentralChatId(state)
  const fromCentral = Number(state[central]?.intervalMin)
  if (Number.isFinite(fromCentral) && fromCentral >= 1 && fromCentral <= 60) return fromCentral
  return CHECK_INTERVAL_DEFAULT
}

// Vistos bajo el central, fusionando los de otros grupos al cambiar.
function seenDelCentral(centralChatId) {
  const seen = loadSeen()
  const ids = [...new Set([
    ...(Array.isArray(seen[centralChatId]) ? seen[centralChatId] : []),
    ...Object.entries(seen)
      .filter(([id]) => id !== centralChatId && id.endsWith('@g.us') && Array.isArray(seen[id]))
      .flatMap(([, list]) => list),
  ])]
  return { seen, ids }
}

// ─── API de Shuu ──────────────────────────────────────────────────────────────

async function fetchRecientes() {
  const data = await httpGet(`${SHUU_URL}/api/anime/recently-added?status=releasing&days=14`, {
    headers: { accept: 'application/json' },
    responseType: 'json',
  })
  return Array.isArray(data?.items) ? data.items : []
}

async function fetchEpisodios(animeId) {
  const data = await httpGet(`${SHUU_URL}/api/anime/${encodeURIComponent(animeId)}/episodes`, {
    headers: { accept: 'application/json' },
    responseType: 'json',
  })
  return Array.isArray(data?.items) ? data.items : []
}

// Eventos por episodio: subtitulado (japonés + subs en español), latino
// (es-419) y castellano (es-ES) llegan en momentos distintos y cada uno
// se avisa/descarga una sola vez. Si varios aparecen en la misma
// revisión, se fusionan en un solo evento para no descargar dos veces.
export function eventosDeEpisodio(anime, ep) {
  const versions = Array.isArray(ep?.versions) ? ep.versions : []
  const langs = new Set(versions.map((v) => String(v.language || '').toLowerCase()))
  const subsCsv = versions.map((v) => String(v.subtitles || '')).join(',')
  const haySubsEs = /(?:^|,)(?:es_419|es_es)(?:,|$)/i.test(subsCsv)
  const tipos = []
  if (langs.has('ja') && haySubsEs) tipos.push('sub')
  if (langs.has('es-419')) tipos.push('lat')
  if (langs.has('es-es')) tipos.push('cas')
  if (!tipos.length) return []
  const base = `shuu:${anime.id}:${ep.season || 1}:${ep.number}`
  return [{
    id: `${base}:${tipos.join('+')}`,
    ids: tipos.map((t) => `${base}:${t}`),
    tipos,
    animeId: anime.id,
    slug: anime.slug || '',
    titulo: anime.title || anime.title_english || anime.slug || 'Anime',
    titleEnglish: anime.titleEnglish || anime.title_english || null,
    crunchyrollId: anime.crunchyrollId || anime.crunchyroll_id || null,
    malId: anime.malId || anime.mal_id || null,
    anilistId: anime.anilist_id || anime.anilistId || null,
    coverImage: anime.cover_image || anime.coverImage || anime.cover || null,
    season: ep.season || 1,
    epNum: ep.number,
    episodesTotal: Number(anime.episodesTotal) || Number(anime.episodes_total) || null,
    episodeTitle: ep.title || null,
    animeFormat: formatLabel(anime.format),
    // Imagen del episodio primero (como re-notify). latest_thumbnail
    // solo sirve si es de este episodio; si no, sería la de otro.
    thumbnail: ep.thumbnail
      || (Number(ep.number) === Number(anime.latest_episode) ? anime.latest_thumbnail : null)
      || null,
    versions,
    langs: [...langs],
    subsLangs: ['es-419', 'es-es'].filter((l) => new RegExp(`(?:^|,)${l.replace('-', '_')}(?:,|$)`, 'i').test(subsCsv)),
  }]
}

export function etiquetaEvento(tipos) {
  const has = (t) => tipos.includes(t)
  if (has('lat') && has('cas')) return 'Latino · Castellano'
  if (has('lat')) return 'Latino'
  if (has('cas')) return 'Castellano'
  return 'Subtitulado'
}

// Todas las variantes disponibles, para la lista de /shuu-example.
export function etiquetaVariantes(tipos) {
  const labels = { sub: 'Subtitulado', lat: 'Latino', cas: 'Castellano' }
  return tipos.map((t) => labels[t]).filter(Boolean).join(' · ') || 'Subtitulado'
}

// Último evento de cada anime reciente, para elegir en /shuu-example.
// En tandas de 5 para no esperar 10 peticiones en serie.
async function fetchEventosRecientesEjemplo(limit = 10) {
  const recientes = await fetchRecientes()
  const seleccion = []
  for (let i = 0; i < recientes.length && seleccion.length < limit; i += 5) {
    const tanda = recientes.slice(i, i + 5)
    const resultados = await Promise.allSettled(tanda.map(async (anime) => {
      const episodios = await fetchEpisodios(anime.id)
      const eventos = episodios.flatMap((ep) => eventosDeEpisodio(anime, ep))
      return eventos.length ? eventos[eventos.length - 1] : null
    }))
    for (const r of resultados) {
      if (r.status === 'fulfilled' && r.value && seleccion.length < limit) seleccion.push(r.value)
    }
  }
  return seleccion
}

// Tipo (TV/TV Short/ONA…), como re-notify: la ficha de Shuu
// (GET /api/anime/<id>) trae el formato de AniList (format:"TV");
// si no viene, se pide a la API de AniList por ID. Sin dato, la
// línea se omite. Caché por anime (solo positivos: un fallo
// transitorio se reintenta en el siguiente episodio).
const FORMAT_LABELS = {
  TV: 'TV', TV_SHORT: 'TV Short', ONA: 'ONA', OVA: 'OVA',
  MOVIE: 'Movie', SPECIAL: 'Special', MUSIC: 'Music',
}

export function formatLabel(format) {
  return FORMAT_LABELS[String(format || '').trim().toUpperCase()] || null
}

async function fetchAnimeFormat(ep) {
  if (ep.animeFormat) return ep.animeFormat
  const key = String(ep.animeId || ep.anilistId || '')
  if (key && global.shuuFormatCache.has(key)) return global.shuuFormatCache.get(key)
  let label = null
  if (ep.animeId) {
    try {
      const data = await httpGet(`${SHUU_URL}/api/anime/${encodeURIComponent(ep.animeId)}`, {
        headers: { accept: 'application/json' },
        responseType: 'json',
        timeout: 10_000,
      })
      label = formatLabel(data?.format)
    } catch (_) {}
  }
  if (!label && ep.anilistId) {
    try {
      const res = await fetch(ANILIST_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': UA },
        body: JSON.stringify({
          query: 'query ($id: Int) { Media(id: $id, type: ANIME) { format } }',
          variables: { id: Number(ep.anilistId) },
        }),
        signal: AbortSignal.timeout(10_000),
      })
      if (res.ok) {
        const data = await res.json()
        label = formatLabel(data?.data?.Media?.format)
      }
    } catch (_) {}
  }
  if (label && key) global.shuuFormatCache.set(key, label)
  return label
}

// Total de capítulos de la temporada, para renombrar el documento
// del capítulo final («12 Final ...»). /shuu-all ya lo trae en el
// evento (ficha); el notificador lo pide a la ficha de Shuu. Caché
// solo de positivos: si aún no se conoce, se reintenta en el
// siguiente episodio. Sin total, el nombre va sin marca.
async function fetchEpisodesTotal(ep) {
  const conocido = Number(ep.episodesTotal)
  if (conocido > 0) return conocido
  const key = String(ep.animeId || '')
  if (key && global.shuuTotalCache.has(key)) return global.shuuTotalCache.get(key)
  let total = null
  if (ep.animeId) {
    try {
      const data = await httpGet(`${SHUU_URL}/api/anime/${encodeURIComponent(ep.animeId)}`, {
        headers: { accept: 'application/json' }, responseType: 'json', timeout: 10_000,
      })
      const ficha = data?.item || data
      total = Number(ficha?.episodesTotal) || null
    } catch (_) {}
  }
  if (total && key) global.shuuTotalCache.set(key, total)
  return total
}

// Nombre del capítulo en español (orden de CID), como re-notify:
// mismo traductor que search-animeinfo.js
// (@vitalets/google-translate-api, gratis), con MyMemory de respaldo
// y el original si todo falla. Caché en memoria. El título genérico
// («Episode 12») se descarta y queda solo el número.
export function tituloCapituloUtil(title) {
  const t = String(title || '').trim()
  if (!t || /^(?:episode|episodio|cap[ií]tulo|capitulo)\s*\d+$/i.test(t)) return null
  return t
}

export async function traducirTituloCapitulo(title) {
  const original = tituloCapituloUtil(title)
  if (!original) return null
  const cache = global.shuuEpisodeTitleEsCache
  if (cache.has(original)) return cache.get(original)
  let resultado = null
  try {
    const res = await googleTranslate(original, { to: 'es', from: 'auto' })
    resultado = String(res?.text || '').trim() || null
  } catch (err) {
    console.warn(`[shuu-notify] Google Translate falló para «${original}»: ${err.message}`)
  }
  if (!resultado) {
    try {
      const data = await httpGet(
        `https://api.mymemory.translated.net/get?q=${encodeURIComponent(original)}&langpair=en|es`,
        { headers: { accept: 'application/json' }, responseType: 'json', timeout: 8000 },
      )
      if (data?.responseStatus === 200 && data?.responseData?.translatedText) {
        resultado = String(data.responseData.translatedText).trim() || null
      }
    } catch (err) {
      console.warn(`[shuu-notify] MyMemory falló para «${original}»: ${err.message}`)
    }
  }
  resultado = resultado || original
  if (cache.size >= 300) cache.delete(cache.keys().next().value)
  cache.set(original, resultado)
  return resultado
}

// Caption de la tarjeta, formato exacto de CID (como re-notify).
// Audios/subs son los que lleva el MKV (japonés/latino/castellano,
// inglés solo si no hay ninguno de esos; subs es-419/es-ES), con
// singular/plural según cantidad. Sin nombre de capítulo queda solo
// el número; sin tipo/audios/subs se omite la línea.
// Audios/subs que lleva el MKV de un episodio, para las captions.
function audiosSubsDe(ep) {
  const langs = new Set((ep.langs?.length
    ? ep.langs
    : (ep.versions || []).map((v) => v.language)
  ).map((l) => String(l || '').toLowerCase()))
  const audios = [
    langs.has('ja') ? 'japonés' : null,
    langs.has('es-419') ? 'latino' : null,
    langs.has('es-es') ? 'castellano' : null,
  ].filter(Boolean)
  if (!audios.length && langs.has('en')) audios.push('inglés')
  const subsCsv = (ep.versions || []).map((v) => String(v.subtitles || '')).join(',')
  const subsLangs = ep.subsLangs?.length
    ? ep.subsLangs
    : ['es-419', 'es-es'].filter((l) => new RegExp(`(?:^|,)${l.replace('-', '_')}(?:,|$)`, 'i').test(subsCsv))
  const subs = subsLangs.map((l) => (String(l).toLowerCase() === 'es-es' ? 'español castellano' : 'español latino'))
  return { audios, subs }
}

export function buildCaption(ep, { episodeTitle = null, animeFormat = null } = {}) {
  const titulo = cleanTitle(ep.titulo, ep.epNum) || ep.titulo
  const nombreCapitulo = tituloCapituloUtil(episodeTitle || ep.episodeTitleEs)
  const tipo = animeFormat || ep.animeFormat || null
  const { audios, subs } = audiosSubsDe(ep)
  return [
    `> ❀ ᴛíᴛᴜʟᴏ » ${titulo}`,
    `> ✰ ᴄᴀᴘɪᴛᴜʟᴏ » ${Number(ep.epNum)}${nombreCapitulo ? ` | ${nombreCapitulo}` : ''}`,
    tipo ? `> ᗢ ᴛɪᴘᴏ » ${tipo}` : null,
    '> ❒ ʀᴇsᴏʟᴜᴄɪóɴ » *1080p*',
    audios.length ? `> ❍ ${audios.length > 1 ? 'ᴀᴜᴅɪᴏs' : 'ᴀᴜᴅɪᴏ'} » ${audios.join(' · ')}` : null,
    subs.length ? `> ⊞ ${subs.length > 1 ? 'sᴜʙs' : 'sᴜʙ'} » ${subs.join(' · ')}` : null,
  ].filter(Boolean).join('\n')
}

// ─── Tarjeta de ESTRENO (capítulo 1, orden de CID 2026-12-23) ────────────────
// Solo temporada 1 ep. 1 del notificador (y /shuu-example manual con
// ep. 1): en vez de la tarjeta normal va la de estreno con títulos
// english/español, fecha, géneros sin #, capítulos, fuente, estudio
// y sinopsis. Episodios 2+ y /shuu-all sin cambio. Datos: ficha de
// Shuu + AniList (source/studios/synonyms); línea sin dato se omite
// y el título en español nunca se inventa: solo si un synonym es
// claramente español.

const MESES_ES = ['ENE', 'FEB', 'MAR', 'ABR', 'MAY', 'JUN', 'JUL', 'AGO', 'SEP', 'OCT', 'NOV', 'DIC']

export function formatearFechaEstreno(startDate) {
  let y = null; let m = null; let d = null
  if (startDate && typeof startDate === 'object') {
    y = Number(startDate.year) || null
    m = Number(startDate.month) || null
    d = Number(startDate.day) || null
  } else if (startDate) {
    const match = String(startDate).match(/^(\d{4})-(\d{2})-(\d{2})/)
    if (match) { y = Number(match[1]); m = Number(match[2]); d = Number(match[3]) }
  }
  if (!y) return null
  if (m && d && MESES_ES[m - 1]) return `${String(d).padStart(2, '0')} ${MESES_ES[m - 1]} ${y}`
  if (m && MESES_ES[m - 1]) return `${MESES_ES[m - 1]} ${y}`
  return String(y)
}

const FUENTE_ES = {
  LIGHT_NOVEL: 'Novela ligera', MANGA: 'Manga', ORIGINAL: 'Original',
  VISUAL_NOVEL: 'Novela visual', VIDEO_GAME: 'Videojuego', NOVEL: 'Novela',
  DOUJINSHI: 'Doujinshi', ANIME: 'Anime', WEB_NOVEL: 'Novela web',
  LIVE_ACTION: 'Live action', GAME: 'Juego', COMIC: 'Cómic',
  MULTIMEDIA_PROJECT: 'Proyecto multimedia', PICTURE_BOOK: 'Libro ilustrado',
  MUSIC: 'Música', OTHER: 'Otro',
}

export function fuenteLabel(source) {
  if (!source) return null
  const key = String(source).trim().toUpperCase().replace(/[\s-]+/g, '_')
  return FUENTE_ES[key] || null
}

// Título en español desde synonyms (AniList/MAL): solo algo
// claramente español (artículo + acentos o «Temporada»), nunca una
// traducción inventada ni el mismo título english/romaji.
export function tituloEspanolDe(synonyms, excluir = []) {
  const fuera = new Set(excluir.filter(Boolean).map((t) => String(t).trim().toLowerCase()))
  for (const s of Array.isArray(synonyms) ? synonyms : []) {
    const t = String(s || '').trim()
    if (!t || fuera.has(t.toLowerCase())) continue
    const esEspanol = /\btemporada\b/i.test(t)
      || (/^(la|el|los|las|una|un)\s/i.test(t) && /[áéíóúñ¡¿]/i.test(t))
      || /\b(de la|del|estiró|corazón|mundo|vida|amor|reino|héroe|magia)\b/i.test(t)
    if (esEspanol) return t
  }
  return null
}

// Plataforma desde externalLinks de AniList (respaldo cuando la
// serie no está en cr-doblajes.json ni trae crunchyrollId en Shuu,
// p. ej. Twisted-Wonderland T2 salió sin plataforma el 2026-12-23).
// AniList nombra los sitios «Disney Plus», «Amazon Prime Video»…:
// se normaliza al nombre corto de la tarjeta. Solo sitios de
// streaming conocidos; el primero que aparezca manda.
const PLATAFORMA_ANILIST = {
  'crunchyroll': 'Crunchyroll',
  'netflix': 'Netflix',
  'disney plus': 'Disney+',
  'disney+': 'Disney+',
  'amazon prime video': 'Prime Video',
  'prime video': 'Prime Video',
  'amazon video': 'Prime Video',
  'hidive': 'HIDIVE',
  'hulu': 'Hulu',
  'hbo max': 'Max',
  'max': 'Max',
  'paramount plus': 'Paramount+',
  'paramount+': 'Paramount+',
  'apple tv+': 'Apple TV+',
  'apple tv plus': 'Apple TV+',
  'peacock': 'Peacock',
  'viki': 'Viki',
  'bilibili': 'Bilibili',
  'muse asia': 'Muse Asia',
  'ani-one asia': 'Ani-One Asia',
  'funimation': 'Funimation',
  'vrv': 'VRV',
  'tubi tv': 'Tubi',
  'tubi': 'Tubi',
  'retrocrush': 'RetroCrush',
  'wakanim': 'Wakanim',
  'animelab': 'AnimeLab',
  'adult swim': 'Adult Swim',
  'iqiyi': 'iQIYI',
  'wetv': 'WeTV',
  'abema': 'ABEMA',
  'u-next': 'U-NEXT',
  'niconico': 'Niconico',
  'youtube': 'YouTube',
}

export function plataformaDeAniList(externalLinks) {
  for (const link of Array.isArray(externalLinks) ? externalLinks : []) {
    // type puede venir STREAMING/INFO/SOCIAL; sin type, manda el
    // nombre conocido. YouTube solo si AniList lo marca streaming
    // (si no, suele ser el canal oficial, no dónde verlo).
    const type = String(link?.type || '').trim().toUpperCase()
    if (type && type !== 'STREAMING') continue
    const site = String(link?.site || '').trim().toLowerCase()
    if (site === 'youtube' && type !== 'STREAMING') continue
    const plataforma = PLATAFORMA_ANILIST[site]
    if (plataforma) return plataforma
  }
  return null
}

export function buildEstrenoCaption(ep, info = {}) {
  // Título completo, con su temporada: cleanTitle la recortaría.
  const titulo = ep.titulo
  const { audios, subs } = audiosSubsDe(ep)
  const english = info.titleEnglish && info.titleEnglish !== titulo ? info.titleEnglish : null
  const fecha = formatearFechaEstreno(info.startDate)
  // Plataforma: tabla de temporada (Netflix, Disney+, Prime Video,
  // HIDIVE, Crunchyroll…) > crunchyrollId de Shuu > externalLinks
  // de AniList.
  const tabla = info.doblajeTabla || {}
  const plataforma = tabla.plataforma
    || (info.crunchyroll ? 'Crunchyroll' : null)
    || info.plataformaAniList
    || plataformaDeAniList(info.externalLinks)
  const fechaLinea = [fecha, plataforma ? `*${plataforma}*` : null].filter(Boolean).join(' | ')
  // Doblaje confirmado: la tabla oficial y Crunchyroll mandan (Shuu
  // sube el latino/castellano después y marcaría ❌ falso, CID
  // 2026-12-23); el audio real del archivo de Shuu también cuenta
  // como prueba. En la tabla, true confirma ✅; null es desconocido
  // (no confirma ni niega: se sigue a API CR/Shuu) y false tampoco
  // niega por sí solo, porque las listas son preliminares.
  const cr = info.doblajeCr || {}
  const hayLatino = tabla.latino === true || Boolean(cr.latino) || audios.includes('latino')
  const hayCastellano = tabla.castellano === true || Boolean(cr.castellano) || audios.includes('castellano')
  const doblaje = `Latino 🇲🇽${hayLatino ? '✅' : ' ❌'} | Castellano 🇪🇸 ${hayCastellano ? '✅' : '❌'}`
  const generos = (Array.isArray(info.genres) ? info.genres : [])
    .map((g) => GENERO_ES[g] || g).filter(Boolean)
  const sinopsis = info.sinopsisEs ? recortarSinopsis(info.sinopsisEs) : null
  return [
    '> 💥💥 ESTRENO 💥💥',
    `> ❀ ᴛíᴛᴜʟᴏ » ${titulo}`,
    english ? `> ⟢ ᴇɴɢʟɪsʜ » ${english}` : null,
    info.titleSpanish ? `> ✿ ᴇsᴘᴀñᴏʟ » ${info.titleSpanish}` : null,
    fechaLinea ? `> ᗢ ғᴇᴄʜᴀ » ${fechaLinea}` : null,
    `> ❍ ᴅᴏʙʟᴀᴊᴇ » ${doblaje}`,
    audios.length ? `> ❍ ᴀᴜᴅɪᴏs » ${audios.join(' · ')}` : null,
    subs.length ? `> ⊞ ${subs.length > 1 ? 'sᴜʙs' : 'sᴜʙ'} » ${subs.join(' · ')}` : null,
    generos.length ? `> ✧ ɢéɴᴇʀᴏs » *${generos.join(' · ')}*` : null,
    info.episodesTotal ? `> ✩ ᴄᴀᴘíᴛᴜʟᴏs » *${info.episodesTotal}*` : null,
    '> ❒ ʀᴇsᴏʟᴜᴄɪóɴ » *1080p*',
    info.fuente ? `> ❖ ғᴜᴇɴᴛᴇ » ${info.fuente}` : null,
    info.estudio ? `> ✦ ᴇsᴛᴜᴅɪᴏ » ${info.estudio}` : null,
    sinopsis ? `> ❖ sɪɴᴏᴘsɪs » ${sinopsis}` : null,
  ].filter(Boolean).join('\n')
}

// ─── Doblajes oficiales de la temporada (JSON editable) ───────────────────
// La tabla vive en src/database/cr-doblajes.json (orden de CID
// 2026-12-23): { temporada, fuente, fecha, series: [{ titulo,
// aliases, temporada, latino, castellano, plataforma, fuente }] }.
// Invierno 2027: anuncio oficial de Crunchyroll del 15-dic-2026
// (13 con latino, 4 también castellano) + Netflix, Disney+, Prime
// Video e HIDIVE según prensa de dic-2026 (animecollector 23-dic,
// LevelUp para THE ONE PIECE, VIZ 21-dic para YAIBA), porque no
// solo Crunchyroll distribuye los animes (CID, 2026-12-23).
// latino/castellano: true = confirmado ✅, false = no anunciado en
// esa fuente, null = desconocido (no confirma ni niega: se sigue a
// API CR/Shuu). Listas PRELIMINARES: la tabla solo suma ✅ (nunca
// marca ❌ por sí sola) y detrás van la API de Crunchyroll y los
// audios de Shuu; la plataforma de la entrada se muestra en la
// línea de fecha de la tarjeta de estreno. Actualizar cada
// temporada editando el JSON (se recarga solo al cambiar el
// archivo, sin reiniciar el bot); temporada: temporada anunciada
// (null = serie nueva/única); si el título trae otra temporada, no
// calza. Si el JSON falta o está roto, se sigue con API CR/Shuu
// sin fallar.
const CR_DOBLAJES_FILE = path.join(DB_DIR, 'cr-doblajes.json')
let crDoblajesCache = { mtimeMs: null, series: [] }

function cargarDoblajesTemporada() {
  let mtimeMs = null
  try { mtimeMs = fs.statSync(CR_DOBLAJES_FILE).mtimeMs } catch {}
  if (mtimeMs !== null && mtimeMs === crDoblajesCache.mtimeMs) return crDoblajesCache.series
  let series = []
  if (mtimeMs !== null) {
    try {
      const data = JSON.parse(fs.readFileSync(CR_DOBLAJES_FILE, 'utf8'))
      if (Array.isArray(data?.series)) {
        series = data.series.filter(e => e && (e.titulo || (Array.isArray(e.aliases) && e.aliases.length)))
      }
    } catch (e) {
      console.warn('[shuu-notify] cr-doblajes.json ilegible, sigo con API CR/Shuu:', e.message)
    }
  }
  crDoblajesCache = { mtimeMs, series }
  return series
}

export function normalizarTituloDub(titulo) {
  return String(titulo || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(?:season|temporada|part|cour)\s*\d+\b/g, ' ')
    .replace(/\b(?:2nd|3rd|4th|5th|ii|iii|iv|v)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// Busca el anime en la tabla oficial por cualquiera de sus títulos
// (romaji/english/synonyms). Devuelve {latino, castellano,
// plataforma} o null; latino/castellano pueden ser true, false o
// null (desconocido).
export function doblajeDeTabla(titulos) {
  const candidatos = (Array.isArray(titulos) ? titulos : [titulos]).filter(Boolean)
  for (const titulo of candidatos) {
    const norm = normalizarTituloDub(titulo)
    if (!norm) continue
    const seasonTitulo = getSeasonNumber(titulo)
    for (const entry of cargarDoblajesTemporada()) {
      if (entry.temporada && seasonTitulo > 1 && entry.temporada !== seasonTitulo) continue
      for (const alias of [entry.titulo, ...(Array.isArray(entry.aliases) ? entry.aliases : [])].filter(Boolean)) {
        const aliasNorm = normalizarTituloDub(alias)
        if (norm === aliasNorm || (aliasNorm.length >= 8 && norm.includes(aliasNorm)) || (norm.length >= 8 && aliasNorm.includes(norm))) {
          return {
            latino: entry.latino === true ? true : (entry.latino === false ? false : null),
            castellano: entry.castellano === true ? true : (entry.castellano === false ? false : null),
            plataforma: entry.plataforma || null,
          }
        }
      }
    }
  }
  return null
}

// ─── Doblaje confirmado en Crunchyroll ─────────────────────────────────────
// Shuu sube primero el subtitulado y el latino/castellano después:
// confirmar ✅/❌ solo con el ep. 1 de Shuu da mala información
// (CID, 2026-12-23). Si hay crunchyrollId (ID de serie, p. ej.
// G79H23Z8P) se consulta Crunchyroll igual que cr-notify: impit,
// www primero y beta-api de respaldo, token anónimo (probado
// 2026-12-23: auth 200 y seasons/episodes 200 por beta-api; www
// dio 403 Cloudflare desde la VM). El audio_locales de la temporada
// solo trae ja-JP; los doblajes reales salen de versions[] de los
// episodios de la temporada más reciente. Si el anónimo falla se
// intenta el refresh_token de AniDL (config/cr_token.yml, el mismo
// de cr-notify, nunca se imprime). Cualquier fallo → null y la
// tarjeta cae a los audios del archivo de Shuu. Timeout corto y
// caché por serie: nunca bloquea ni falla el envío.

const CR_BASES = ['https://www.crunchyroll.com', 'https://beta-api.crunchyroll.com']
const CR_UA = 'Crunchyroll/ANDROIDTV/3.81.0_22375 (Android 16; en-US; sdk_gphone64_x86_64)'
// Credencial pública de cliente Android TV, la misma fallback de
// crunchyroll-notify.js.
const CR_BASIC_ANON = 'Basic c3pybGY4eHJsd2dlMjJteW0xemc6RzBJRHB6aFN3SUNiVFlEaVMyZEdNd2ljVHc4ZVVNSTA='
const CR_DUB_TIMEOUT_MS = 6_000
const CR_DUB_CACHE_MS = 12 * 60 * 60_000
const CR_DUB_NEG_CACHE_MS = 60 * 60_000

let shuuImpitPromise = null
function getShuuImpit() {
  if (!shuuImpitPromise) {
    shuuImpitPromise = import('impit')
      .then(({ Impit }) => new Impit({ browser: 'chrome' }))
      .catch(() => null)
  }
  return shuuImpitPromise
}

async function crTlsFetch(url, options = {}) {
  const impit = await getShuuImpit()
  if (!impit) return fetch(url, options)
  return impit.fetch(String(url), options)
}

function readCrRefreshToken() {
  const dirs = [
    process.env.ANIDL_DIR,
    path.join(process.cwd(), 'multi-downloader-nx'),
    path.join(process.cwd(), 'anidl'),
  ].filter(Boolean)
  for (const dir of dirs) {
    try {
      const content = fs.readFileSync(path.join(dir, 'config', 'cr_token.yml'), 'utf8')
      const match = content.match(/^\s*refresh_token\s*:\s*['"]?([A-Za-z0-9._-]+)['"]?/m)
      if (match?.[1]) return match[1].trim()
    } catch (_) {}
  }
  return null
}

async function crPostToken(formParams) {
  for (const base of [...CR_BASES].reverse()) { // beta primero en auth, como cr-notify
    try {
      const res = await crTlsFetch(`${base}/auth/v1/token`, {
        method: 'POST',
        headers: {
          Authorization: CR_BASIC_ANON, Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'User-Agent': CR_UA,
        },
        body: new URLSearchParams(formParams).toString(),
        signal: AbortSignal.timeout(CR_DUB_TIMEOUT_MS),
      })
      if (res.ok) return await res.json().catch(() => null)
    } catch (_) {}
  }
  return null
}

async function getCrToken() {
  const cached = global.shuuCrToken
  if (cached.token && Date.now() < cached.exp - 30_000) return cached.token
  const pair = Buffer.from(CR_BASIC_ANON.slice(6), 'base64').toString('utf8').split(':')
  const deviceId = globalThis.crypto?.randomUUID?.() || `shuu-${Date.now()}`
  let data = await crPostToken({
    grant_type: 'client_id', scope: 'offline_access',
    device_id: deviceId, device_name: 'emu64xa', device_type: 'ANDROIDTV',
    client_id: pair[0], client_secret: pair[1],
  })
  if (!data?.access_token) {
    const refreshToken = readCrRefreshToken()
    if (refreshToken) {
      data = await crPostToken({
        grant_type: 'refresh_token', refresh_token: refreshToken,
        scope: 'offline_access', client_id: pair[0], client_secret: pair[1],
        device_id: deviceId, device_name: 'emu64xa', device_type: 'ANDROIDTV',
      })
    }
  }
  if (!data?.access_token) return null
  cached.token = data.access_token
  cached.exp = Date.now() + (Number(data.expires_in) || 3600) * 1000
  return cached.token
}

async function crGetJson(token, pathAndQuery) {
  for (const base of CR_BASES) { // www primero, beta-api respaldo
    try {
      const res = await crTlsFetch(`${base}${pathAndQuery}`, {
        headers: { Authorization: `Bearer ${token}`, 'User-Agent': CR_UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(CR_DUB_TIMEOUT_MS),
      })
      if (!res.ok) continue
      const json = await res.json().catch(() => null)
      const data = Array.isArray(json?.data) ? json.data : (Array.isArray(json?.items) ? json.items : [])
      if (data.length) return data
    } catch (_) {}
  }
  return []
}

// Locales de audio de los episodios de una temporada (versions[]).
export function crLocalesDeEpisodios(rows) {
  const locales = new Set()
  const norm = (c) => String(c || '').trim().replace(/_/g, '-').toLowerCase()
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row?.audio_locale) locales.add(norm(row.audio_locale))
    for (const v of Array.isArray(row?.versions) ? row.versions : []) {
      if (v?.audio_locale) locales.add(norm(v.audio_locale))
    }
  }
  return {
    latino: locales.has('es-419') || locales.has('es-la'),
    castellano: locales.has('es-es'),
  }
}

export async function fetchCrDoblaje(crunchyrollId) {
  const id = String(crunchyrollId || '').trim()
  if (!/^[A-Za-z0-9]{6,}$/.test(id)) return null
  const cached = global.shuuCrDubCache.get(id)
  if (cached && Date.now() < cached.exp) return cached.value
  let value = null
  try {
    const token = await getCrToken()
    if (token) {
      let seasons = await crGetJson(token, `/content/v2/cms/series/${id}/seasons?locale=es-419&preferred_audio_language=ja-JP`)
      if (!seasons.length) {
        seasons = await crGetJson(token, `/content/v2/cms/series/${id}/seasons?locale=en-US&preferred_audio_language=ja-JP`)
      }
      // Temporada más reciente con episodios (la del estreno); si la
      // última aún no tiene, se prueba la anterior (máx. 3).
      const ordenadas = [...seasons]
        .filter((s) => s?.id)
        .sort((a, b) => (Number(b.season_number) || 0) - (Number(a.season_number) || 0))
        .slice(0, 3)
      for (const season of ordenadas) {
        let rows = await crGetJson(token, `/content/v2/cms/seasons/${season.id}/episodes?locale=es-419&preferred_audio_language=ja-JP`)
        if (!rows.length) {
          rows = await crGetJson(token, `/content/v2/cms/seasons/${season.id}/episodes?locale=en-US&preferred_audio_language=ja-JP`)
        }
        if (rows.length) { value = crLocalesDeEpisodios(rows); break }
      }
    }
  } catch (_) { value = null }
  if (global.shuuCrDubCache.size >= 300) global.shuuCrDubCache.delete(global.shuuCrDubCache.keys().next().value)
  global.shuuCrDubCache.set(id, {
    value,
    exp: Date.now() + (value ? CR_DUB_CACHE_MS : CR_DUB_NEG_CACHE_MS),
  })
  return value
}

// Info de estreno: ficha Shuu (english, crunchyrollId, startDate,
// episodesTotal, géneros, sinopsis) + AniList (english, synonyms,
// source, estudio principal, externalLinks para la plataforma de
// respaldo). Caché por anime; cualquier fallo deja la tarjeta con
// lo que haya, nunca bloquea el envío.
async function fetchEstrenoInfo(ep) {
  const key = String(ep.animeId || ep.anilistId || ep.titulo || '')
  if (key && global.shuuEstrenoCache.has(key)) return global.shuuEstrenoCache.get(key)
  const info = {
    titleEnglish: ep.titleEnglish || null,
    titleSpanish: null,
    crunchyroll: Boolean(ep.crunchyrollId),
    crunchyrollId: ep.crunchyrollId || null,
    doblajeCr: null,
    doblajeTabla: null,
    plataformaAniList: null,
    startDate: null,
    episodesTotal: null,
    genres: [],
    fuente: null,
    estudio: null,
    sinopsisEs: null,
    cover: ep.coverImage || null,
  }
  let description = null
  let synonyms = []
  if (ep.animeId) {
    try {
      const data = await httpGet(`${SHUU_URL}/api/anime/${encodeURIComponent(ep.animeId)}`, {
        headers: { accept: 'application/json' }, responseType: 'json', timeout: 10_000,
      })
      const ficha = data?.item || data
      if (ficha?.id) {
        info.titleEnglish = info.titleEnglish || ficha.titleEnglish || null
        info.crunchyroll = info.crunchyroll || Boolean(ficha.crunchyrollId)
        info.crunchyrollId = info.crunchyrollId || ficha.crunchyrollId || null
        info.startDate = ficha.startDate || null
        info.episodesTotal = Number(ficha.episodesTotal) || null
        info.genres = Array.isArray(ficha.genres) ? ficha.genres : []
        info.cover = info.cover || ficha.cover || null
        description = ficha.description || null
      }
    } catch (_) {}
  }
  if (ep.anilistId) {
    try {
      const res = await fetch(ANILIST_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': UA },
        body: JSON.stringify({
          query: `query ($id: Int) { Media(id: $id, type: ANIME) {
            title { english romaji } synonyms source episodes genres description(asHtml: false)
            startDate { year month day }
            studios(isMain: true) { nodes { name } }
            externalLinks { site type }
            coverImage { extraLarge large }
          } }`,
          variables: { id: Number(ep.anilistId) },
        }),
        signal: AbortSignal.timeout(10_000),
      })
      if (res.ok) {
        const media = (await res.json())?.data?.Media
        if (media) {
          info.titleEnglish = info.titleEnglish || media.title?.english || null
          synonyms = Array.isArray(media.synonyms) ? media.synonyms : []
          info.fuente = fuenteLabel(media.source)
          info.estudio = media.studios?.nodes?.[0]?.name || null
          info.episodesTotal = info.episodesTotal || Number(media.episodes) || null
          if (!info.genres.length && Array.isArray(media.genres)) info.genres = media.genres
          if (!info.startDate && media.startDate?.year) info.startDate = media.startDate
          description = description || media.description || null
          info.plataformaAniList = plataformaDeAniList(media.externalLinks)
          info.cover = info.cover || media.coverImage?.extraLarge || media.coverImage?.large || null
        }
      }
    } catch (_) {}
  }
  // Doblaje confirmado en Crunchyroll; si falla, null y la tarjeta
  // usa los audios del archivo de Shuu.
  if (info.crunchyrollId) info.doblajeCr = await fetchCrDoblaje(info.crunchyrollId).catch(() => null)
  // Tabla oficial de la temporada (primera fuente, solo suma ✅).
  info.doblajeTabla = doblajeDeTabla([ep.titulo, info.titleEnglish, ...synonyms])
  info.titleSpanish = tituloEspanolDe(synonyms, [ep.titulo, info.titleEnglish])
  if (description) info.sinopsisEs = await traducirSinopsis(description).catch(() => null)
  if (key) {
    if (global.shuuEstrenoCache.size >= 300) global.shuuEstrenoCache.delete(global.shuuEstrenoCache.keys().next().value)
    global.shuuEstrenoCache.set(key, info)
  }
  return info
}

// ─── Imagen tarjeta: episodio primero, MAL/AniList de respaldo ──────────────

// Shuu devuelve rutas relativas (/api/uploads/…): sin absolutizar,
// fetch() las rechaza y la imagen nunca llegaba.
export function urlAbsolutaShuu(url) {
  if (!url) return null
  try { return new URL(url, SHUU_URL).href } catch (_) { return null }
}

function getCachedCover(key) {
  if (!key || !global.shuuCoverCache.has(key)) return undefined
  const value = global.shuuCoverCache.get(key)
  if (value === null) {
    const negAt = global.shuuCoverNegTime.get(key) || 0
    if (Date.now() - negAt >= COVER_NEGATIVE_TTL_MS) {
      global.shuuCoverCache.delete(key)
      global.shuuCoverNegTime.delete(key)
      return undefined
    }
  }
  return value
}

function setCachedCover(key, cover) {
  if (!key) return
  while (global.shuuCoverCache.size >= COVER_CACHE_MAX) {
    const oldest = global.shuuCoverCache.keys().next().value
    if (oldest === undefined) break
    global.shuuCoverCache.delete(oldest)
    global.shuuCoverNegTime.delete(oldest)
  }
  global.shuuCoverCache.set(key, cover)
  if (cover === null) global.shuuCoverNegTime.set(key, Date.now())
  else global.shuuCoverNegTime.delete(key)
}

async function getCover(ep) {
  const titulo = cleanTitle(ep.titulo, ep.epNum) || ep.titulo
  const key = String(ep.anilistId || titulo).toLowerCase()
  const cached = getCachedCover(key)
  if (cached !== undefined) return cached
  try {
    const clientId = fs.readFileSync(path.join(process.cwd(), 'tmp/cr-notify/mal-client-id.txt'), 'utf8').trim()
    if (clientId) {
      const data = await httpGet(
        `https://api.myanimelist.net/v2/anime?q=${encodeURIComponent(titulo)}&limit=5&fields=title,main_picture`,
        { headers: { accept: 'application/json', 'x-mal-client-id': clientId }, timeout: 10_000, responseType: 'json' },
      )
      const pic = data?.data?.[0]?.node?.main_picture
      const cover = pic?.large || pic?.medium
      if (cover) { setCachedCover(key, cover); return cover }
    }
  } catch (_) {}
  try {
    const query = ep.anilistId
      ? 'query ($id: Int) { Media(id: $id, type: ANIME) { coverImage { extraLarge large medium } } }'
      : 'query ($search: String) { Page(perPage: 3) { media(search: $search, type: ANIME) { coverImage { extraLarge large medium } } } }'
    const variables = ep.anilistId ? { id: Number(ep.anilistId) } : { search: titulo }
    const res = await fetch(ANILIST_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': UA },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(10_000),
    })
    if (res.ok) {
      const data = await res.json()
      const media = data?.data?.Media || data?.data?.Page?.media?.[0]
      const cover = media?.coverImage?.extraLarge || media?.coverImage?.large || media?.coverImage?.medium
      if (cover) { setCachedCover(key, cover); return cover }
    }
  } catch (_) {}
  setCachedCover(key, null)
  return null
}

// ─── Descarga HLS → MKV multi-audio con subs ──────────────────────────────────
// Token anónimo por versión; el master firmado trae video 1080/720/480,
// audios y subs VTT separados por idioma. ffmpeg copia sin recodificar:
// 1080p + japonés/latino/castellano (inglés solo de respaldo) + subs
// es-419/es-ES. Si ffmpeg falla, queda solo la tarjeta.

function run(cmd, args, timeout = DL_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) { err.stdout = stdout; err.stderr = stderr; reject(err) } else resolve(stdout)
    })
  })
}

const normLang = (l) => String(l || '').trim().toLowerCase().replace(/_/g, '-')

// Parsea el master HLS: pistas AUDIO/SUBTITLES con su LANGUAGE exacto y
// variantes de video en orden. La API puede declarar subs/audios que el
// manifiesto de ese episodio no trae (en vivo: ffmpeg murió con
// "Stream map '0:s:m:language:es-419' matches no streams"), así que solo
// se mapea lo que el manifiesto confirma. Los subs guardan además su
// URI: el ffmpeg del host rechaza mapearlos desde el HLS
// ("Failed to set value '0:s:0' for option 'map': Invalid argument"),
// así que el VTT se descarga aparte y entra como input extra.
export function parseManifiestoShuu(texto) {
  const audios = []
  const subs = []
  const variantes = []
  const lineas = String(texto || '').split(/\r?\n/)
  for (let i = 0; i < lineas.length; i++) {
    const linea = lineas[i].trim()
    if (linea.startsWith('#EXT-X-MEDIA:')) {
      const tipo = linea.match(/TYPE=([A-Z]+)/)?.[1]
      const idioma = linea.match(/LANGUAGE="([^"]+)"/)?.[1]
      if (!idioma) continue
      if (tipo === 'AUDIO') audios.push(idioma)
      else if (tipo === 'SUBTITLES') {
        subs.push({
          lang: idioma,
          uri: linea.match(/URI="([^"]+)"/)?.[1] || null,
          name: linea.match(/NAME="([^"]+)"/)?.[1] || idioma,
        })
      }
    } else if (linea.startsWith('#EXT-X-STREAM-INF:')) {
      const res = linea.match(/RESOLUTION=(\d+)x(\d+)/)
      const bw = linea.match(/BANDWIDTH=(\d+)/)
      variantes.push({
        ancho: res ? Number(res[1]) : 0,
        alto: res ? Number(res[2]) : 0,
        bandwidth: bw ? Number(bw[1]) : 0,
      })
    }
  }
  return { audios, subs, variantes }
}

export function mapasFfmpeg(langs, subsLangs = [], manifiesto = null) {
  // Con manifiesto: solo audios que existen en él, mapeados por índice
  // de stream de su tipo (ffmpeg rechaza `m:language:<lang>?`: el `?`
  // opcional no va tras un selector de metadata). Sin manifiesto: lo
  // que declara la API, por metadata y sin `?`. Los subs NUNCA se
  // mapean desde el HLS (el ffmpeg del host rechaza `0:s:0`): se
  // devuelven en subsPistas con su URI para bajar el VTT aparte; sin
  // manifiesto no hay URI y los subs se omiten sin matar la descarga.
  const langDe = (e) => (typeof e === 'string' ? e : e?.lang)
  const buscar = (lista, deseado) => {
    const idx = lista.findIndex((l) => normLang(langDe(l)) === deseado)
    return idx < 0 ? null : { lang: langDe(lista[idx]), idx, entry: lista[idx] }
  }
  const audiosDisp = manifiesto ? manifiesto.audios : langs
  const subsDisp = manifiesto ? manifiesto.subs : subsLangs
  const audiosSel = ['ja', 'es-419', 'es-es']
    .map((d) => buscar(audiosDisp, d))
    .filter(Boolean)
  if (!audiosSel.length) {
    const en = buscar(audiosDisp, 'en')
    if (en) audiosSel.push(en)
  }
  const subsSel = ['es-419', 'es-es']
    .map((d) => buscar(subsDisp, d))
    .filter(Boolean)
  const audios = audiosSel.map((s) => s.lang)
  const subs = subsSel.map((s) => s.lang)
  // Video: la variante de mayor resolución según el orden del manifiesto.
  let videoIdx = 0
  if (manifiesto?.variantes?.length) {
    manifiesto.variantes.forEach((v, i) => {
      const mejor = manifiesto.variantes[videoIdx]
      if (v.alto > mejor.alto || (v.alto === mejor.alto && v.bandwidth > mejor.bandwidth)) videoIdx = i
    })
  }
  const args = ['-map', `0:v:${videoIdx}`]
  for (const s of audiosSel) {
    args.push('-map', manifiesto ? `0:a:${s.idx}` : `0:a:m:language:${s.lang}`)
  }
  if (!audiosSel.length && audiosDisp.length) args.push('-map', '0:a:0?')
  const subsPistas = subsSel.map((s) => ({
    lang: s.lang,
    uri: manifiesto ? (s.entry?.uri || null) : null,
    name: s.entry?.name || s.lang,
  }))
  return { args, audios, subs, subsPistas }
}

// Segmentos de una playlist HLS de subs (líneas que no son tags).
export function segmentosPlaylistHls(texto) {
  return String(texto || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
}

// Une segmentos WebVTT en un solo archivo: un header y los cues de cada
// segmento sin su header ni X-TIMESTAMP-MAP. En Shuu es un solo VTT
// completo por idioma; esto cubre el caso de varios segmentos.
export function unirVtt(textos) {
  const cuerpos = textos.map((t) => {
    const limpio = String(t || '').replace(/^\uFEFF/, '')
    const corte = limpio.indexOf('\n\n')
    const cuerpo = corte >= 0 ? limpio.slice(corte + 2) : limpio.replace(/^WEBVTT[^\n]*\n?/, '')
    return cuerpo
      .split(/\r?\n/)
      .filter((l) => !l.startsWith('X-TIMESTAMP-MAP'))
      .join('\n')
      .trim()
  }).filter(Boolean)
  return `WEBVTT\n\n${cuerpos.join('\n\n')}\n`
}

// Baja el VTT de una pista de subs (playlist .m3u8 → segmento(s) .vtt, o
// .vtt directo) y lo deja como archivo local para input extra de ffmpeg.
// Devuelve { lang, name, path } o null si no se pudo: ese sub se omite
// y la descarga sigue sin él.
export async function descargarSubsVtt(pista, signedUrl, destDir) {
  if (!pista?.uri) return null
  try {
    const playlistUrl = new URL(pista.uri, signedUrl).href
    const headers = { referer: `${SHUU_URL}/` }
    let vtt = null
    if (/\.vtt(?:\?|$)/i.test(playlistUrl)) {
      vtt = await httpGet(playlistUrl, { headers, timeout: 30_000 })
    } else {
      const playlist = await httpGet(playlistUrl, { headers, timeout: 30_000 })
      if (/^\uFEFF?WEBVTT/.test(playlist.trimStart())) {
        vtt = playlist
      } else {
        const segmentos = segmentosPlaylistHls(playlist)
        if (!segmentos.length) throw new Error('playlist de subs sin segmentos')
        const textos = []
        for (const seg of segmentos) {
          textos.push(await httpGet(new URL(seg, playlistUrl).href, { headers, timeout: 30_000 }))
        }
        vtt = unirVtt(textos)
      }
    }
    if (!/^\uFEFF?WEBVTT/.test(String(vtt).trimStart())) throw new Error('el archivo de subs no es WebVTT')
    const file = path.join(destDir, `shuu_subs_${normLang(pista.lang).replace(/[^a-z0-9]+/g, '_')}.vtt`)
    await fsp.writeFile(file, vtt, 'utf8')
    return { lang: pista.lang, name: pista.name || pista.lang, path: file }
  } catch (err) {
    console.warn(`[shuu-notify] Subs ${pista.lang} omitidos (${err.message}); la descarga sigue sin ellos`)
    return null
  }
}

async function descargarEpisodio(ep, destPath) {
  const version = ep.versions.find((v) => String(v.language).toLowerCase() === 'ja') || ep.versions[0]
  if (!version) throw new Error('Episodio sin versiones')
  const versionId = version.id ?? version.versionId
  const token = await httpGet(`${SHUU_URL}/api/stream/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ versionId, animeId: ep.animeId }),
    responseType: 'json',
    timeout: 30_000,
  })
  const signedUrl = token?.signedUrl
  if (!signedUrl) throw new Error('Shuu no devolvió signedUrl')
  // Manifiesto real del episodio: solo se mapean pistas que existan ahí.
  let manifiesto = null
  try {
    const texto = await httpGet(signedUrl, {
      headers: { referer: `${SHUU_URL}/` },
      timeout: 30_000,
    })
    manifiesto = parseManifiestoShuu(texto)
    if (!manifiesto.variantes.length && !manifiesto.audios.length) manifiesto = null
  } catch (err) {
    console.warn(`[shuu-notify] No se pudo leer el manifiesto HLS (${err.message}); mapeo según API`)
  }
  const { args: maps, audios, subsPistas } = mapasFfmpeg(ep.langs, ep.subsLangs, manifiesto)
  // Subs VTT aparte como inputs extra (nunca -map 0:s del HLS). Si un
  // VTT no baja, ese sub se omite y la descarga sigue.
  const destDir = path.dirname(destPath)
  const subsFiles = []
  for (const pista of subsPistas) {
    const bajado = await descargarSubsVtt(pista, signedUrl, destDir)
    if (bajado) subsFiles.push(bajado)
  }
  const subsOk = subsFiles.map((s) => s.lang)
  console.log(`[shuu-notify] Descargando ${ep.titulo} ep ${ep.epNum}: audios [${audios.join(', ') || 'ninguno'}], subs [${subsOk.join(', ') || 'ninguno'}]${manifiesto ? '' : ' (sin manifiesto, subs omitidos)'}`)
  const proxy = process.env.https_proxy || process.env.HTTPS_PROXY
  const argsFfmpeg = (conSubs) => {
    const args = ['-y', '-v', 'error']
    if (proxy) args.push('-http_proxy', proxy)
    args.push(
      '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5',
      '-headers', `User-Agent: ${UA}\r\nReferer: ${SHUU_URL}/\r\n`,
      '-i', signedUrl,
    )
    const lista = conSubs ? subsFiles : []
    for (const s of lista) args.push('-i', s.path)
    args.push(...maps)
    lista.forEach((s, i) => {
      args.push('-map', `${i + 1}:0`)
    })
    args.push('-c', 'copy')
    lista.forEach((s, i) => {
      args.push(
        `-metadata:s:s:${i}`, `language=${s.lang}`,
        `-metadata:s:s:${i}`, `title=${s.name}`,
      )
    })
    args.push(destPath)
    return args
  }
  const detalleError = (err) => String(err.stderr || err.message || '')
    .split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-3).join(' | ')
  try {
    try {
      await run('ffmpeg', argsFfmpeg(true))
    } catch (err) {
      // Si ffmpeg se queja de los subs, reintenta sin ellos: los subs
      // nunca matan la descarga del episodio.
      if (!subsFiles.length || !/map|subtitle|webvtt|invalid argument/i.test(String(err.stderr || err.message || ''))) throw err
      console.warn(`[shuu-notify] ffmpeg rechazó los subs (${detalleError(err)}); reintento sin subs`)
      await run('ffmpeg', argsFfmpeg(false))
    }
  } catch (err) {
    throw new Error(`ffmpeg falló descargando de Shuu: ${detalleError(err) || err.message}`)
  } finally {
    for (const s of subsFiles) await fsp.unlink(s.path).catch(() => {})
  }
  const stat = await fsp.stat(destPath).catch(() => null)
  if (!stat || stat.size < MIN_VALID_BYTES) {
    throw new Error(`Descarga de Shuu inválida: archivo de ${stat?.size ?? 0} bytes, no se envía`)
  }
  return { sizeBytes: stat.size }
}

// ─── Envío de episodios y cola ────────────────────────────────────────────────

// opciones.sinTarjeta: solo documento, sin tarjeta por capítulo
// (/shuu-all, orden de CID 2026-12-23: solo la tarjeta inicial de
// temporada). El notificador y /shuu-example van sin la opción.
async function enviarEpisodio(recipients, ep, item = {}, opciones = {}) {
  const centralChatId = recipients[0]
  item.centralMessages ||= { tarjeta: null, documento: null }
  item.entregados ||= { tarjeta: [], documento: [] }
  const estadoTarjeta = {
    centralMsg: item.centralMessages.tarjeta,
    entregados: new Set(item.entregados.tarjeta),
  }
  const estadoDocumento = {
    centralMsg: item.centralMessages.documento,
    entregados: new Set(item.entregados.documento),
  }
  const guardarEstado = () => {
    item.centralMessages.tarjeta = estadoTarjeta.centralMsg
    item.centralMessages.documento = estadoDocumento.centralMsg
    item.entregados.tarjeta = [...estadoTarjeta.entregados]
    item.entregados.documento = [...estadoDocumento.entregados]
  }
  const fallidos = []
  const sinTarjeta = opciones.sinTarjeta === true

  let tarjeta = null
  if (!sinTarjeta) {
  // Capítulo 1 (temporada 1): tarjeta de ESTRENO con portada del
  // anime; el resto, tarjeta normal con imagen del episodio.
  const esEstreno = Number(ep.season || 1) === 1 && Number(ep.epNum) === 1
  const estrenoInfo = esEstreno ? await fetchEstrenoInfo(ep).catch(() => null) : null
  let coverBuffer = null
  const descargarImagen = async (url) => {
    const absoluta = urlAbsolutaShuu(url)
    if (!absoluta) return null
    const buf = await httpGet(absoluta, { responseType: 'buffer', timeout: 10_000 })
    return Buffer.isBuffer(buf) && buf.length > 512 ? buf : null
  }
  try {
    if (esEstreno) {
      // Portada del anime primero (MAL/AniList/Shuu), episodio de respaldo.
      const coverUrl = await getCover(ep).catch(() => null) || estrenoInfo?.cover || ep.coverImage
      coverBuffer = await descargarImagen(coverUrl).catch(() => null)
      if (!coverBuffer) coverBuffer = await descargarImagen(ep.thumbnail).catch(() => null)
    } else {
      coverBuffer = await descargarImagen(ep.thumbnail).catch(() => null)
      if (!coverBuffer) {
        const coverUrl = await getCover(ep) || ep.coverImage
        coverBuffer = await descargarImagen(coverUrl).catch(() => null)
      }
      if (!coverBuffer && ep.coverImage) {
        coverBuffer = await descargarImagen(ep.coverImage).catch(() => null)
      }
    }
  } catch (err) {
    console.warn(`[shuu-notify] No se pudo obtener la imagen de ${ep.titulo}: ${err.message}`)
  }

  let caption
  if (esEstreno && estrenoInfo) {
    caption = buildEstrenoCaption(ep, estrenoInfo)
  } else {
    // Tarjeta en el formato de CID: nombre del capítulo en español y
    // tipo (TV/TV Short/ONA…) como re-notify, en paralelo y con caché.
    const [episodeTitleEs, animeFormat] = await Promise.all([
      traducirTituloCapitulo(ep.episodeTitle).catch(() => tituloCapituloUtil(ep.episodeTitle)),
      fetchAnimeFormat(ep).catch(() => null),
    ])
    caption = buildCaption(ep, { episodeTitle: episodeTitleEs, animeFormat })
  }
  tarjeta = coverBuffer ? { image: coverBuffer, caption, hd: true } : { text: caption }
  // Portada como tio-notify: primero solo al central, antes de descargar;
  // a cada receptor le llega reenviada justo antes de su documento.
  fallidos.push(...await entregarParte([centralChatId], tarjeta, estadoTarjeta))
  guardarEstado()
  if (fallidos.some((f) => f.chatId === centralChatId)) {
    throw fallidos.find((f) => f.chatId === centralChatId).err
  }
  }

  let sizeMB = 0
  await fsp.mkdir(TEMP_VIDEOS_DIR, { recursive: true })
  const tmpDir = path.join(TEMP_VIDEOS_DIR, `shuu_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`)
  await fsp.mkdir(tmpDir, { recursive: true })
  try {
    const episodesTotal = await fetchEpisodesTotal(ep).catch(() => null)
    const fileName = buildFileName(ep.titulo, ep.epNum, ep.slug, ep.season, episodesTotal)
    const videoPath = path.join(tmpDir, fileName)
    const { sizeBytes } = await descargarEpisodio(ep, videoPath)
    if (!sizeBytes || sizeBytes < MIN_VALID_BYTES) {
      throw new Error(`Descarga de Shuu inválida: archivo de ${sizeBytes || 0} bytes, no se envía`)
    }
    sizeMB = Number((sizeBytes / 1024 / 1024).toFixed(1))
    let jpegThumbnail
    try { jpegThumbnail = await jpegThumbnailLibrary.createJpegThumbnail(videoPath) } catch (_) {}
    const documento = {
      document: { url: videoPath },
      fileName,
      mimetype: 'video/x-matroska',
      jpegThumbnail,
    }
    // Grupo por grupo como tio-notify: al receptor primero la portada
    // reenviada y enseguida el documento reenviado. El central va
    // primero para que exista el mensaje a reenviar.
    for (const chatId of recipients) {
      if (!sinTarjeta && chatId !== centralChatId) {
        const falloTarjeta = await entregarParteA(centralChatId, chatId, tarjeta, estadoTarjeta)
        if (falloTarjeta) fallidos.push(falloTarjeta)
        guardarEstado()
      }
      const falloDocumento = await entregarParteA(centralChatId, chatId, documento, estadoDocumento)
      if (falloDocumento) fallidos.push(falloDocumento)
      guardarEstado()
    }
  } catch (err) {
    // Nunca dar por enviado un episodio sin documento (antes quedaba
    // "Enviado ... 0 MB" y se marcaba visto): error claro para que la
    // cola reintente o avise, sin duplicar la tarjeta ya entregada.
    guardarEstado()
    throw new Error(`No se envió el documento de ${ep.titulo} ep ${zeroPad(ep.epNum)}: ${err.message}`)
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
  guardarEstado()
  if (!sizeMB || !estadoDocumento.entregados.size) {
    throw new Error(`No se envió el documento de ${ep.titulo} ep ${zeroPad(ep.epNum)}: descarga de ${sizeMB} MB sin entregar`)
  }
  if (fallidos.length) {
    const detalle = fallidos.map((f) => `${f.chatId}: ${f.err.message}`).join('; ')
    throw new Error(`Entrega parcial (${recipients.length - new Set(fallidos.map((f) => f.chatId)).size}/${recipients.length} grupos): ${detalle}`)
  }
  global.shuuLastSent = { titulo: ep.titulo, epNum: ep.epNum, at: Date.now(), sizeMB, recipientsCount: recipients.length }
  console.log(`[shuu-notify] 🚀 Enviado: ${ep.titulo} ep ${ep.epNum} (${etiquetaEvento(ep.tipos)}, ${sizeMB} MB, central: ${centralChatId}, grupos: ${recipients.length})`)
}

function queueKey(item) {
  return item.manual ? `${item.chatId}:${item.ep.id}` : item.ep.id
}

function removeQueueItem(item) {
  const idx = global.shuuEpisodeQueue.indexOf(item)
  if (idx !== -1) global.shuuEpisodeQueue.splice(idx, 1)
  global.shuuQueuedIds.delete(queueKey(item))
}

async function procesarCola() {
  // Si /shuu-all está enviando un capítulo, el notificador espera a
  // que termine ese capítulo (shuu-all cede el turno entre capítulos
  // y vuelve a llamar a procesarCola); nunca descargan en paralelo.
  if (global.shuuQueueRunning || global.shuuAllSending || !global.shuuEpisodeQueue.length) return
  global.shuuQueueRunning = true
  try {
    while (global.shuuEpisodeQueue.length) {
      const item = global.shuuEpisodeQueue[0]
      const { ep } = item
      const recipients = item.manual ? (item.recipients ?? [item.chatId]) : getRecipientChatIds()
      if (!recipients.length) { removeQueueItem(item); continue }
      item.chatId = recipients[0]
      global.shuuCurrentJob = {
        chatId: recipients[0], titulo: ep.titulo, epNum: ep.epNum,
        recipientsCount: recipients.length, startedAt: Date.now(),
      }
      let finished = false
      for (let intento = 1; intento <= 3 && !finished; intento += 1) {
        if (!socketVivo()) {
          await sleep(180_000)
          continue
        }
        try {
          await enviarEpisodio(recipients, ep, item)
          finished = true
          removeQueueItem(item)
          global.shuuLastError = null
          // Entrega real a cada grupo: se anota en el registro por
          // chat de /shuu-all para que no lo reenvíe a quien ya lo
          // recibió. Los vistos del notificador no sirven para eso
          // (incluyen la base sembrada al activar, nunca enviada).
          for (const chatId of recipients) {
            registrarAllSent(chatId, ep.animeId, `${ep.season || 1}:${ep.epNum}`)
          }
          if (!item.manual) {
            const seenKey = getCentralChatId() || item.chatId
            const { seen, ids } = seenDelCentral(seenKey)
            for (const id of ep.ids) if (!ids.includes(id)) ids.push(id)
            seen[seenKey] = ids.slice(-MAX_SEEN_PER_CHAT)
            saveSeen(seen)
            limpiarFallo(ep.id)
          }
        } catch (err) {
          global.shuuLastError = { message: err.message, at: Date.now() }
          const transient = TRANSIENT_SEND_ERROR_RE.test(String(err?.message || ''))
          if (transient && intento < 3) {
            await sleep(intento * 120_000)
          } else if (transient && (item.requeues || 0) < MAX_REQUEUES) {
            item.requeues = (item.requeues || 0) + 1
            const idx = global.shuuEpisodeQueue.indexOf(item)
            if (idx !== -1) global.shuuEpisodeQueue.splice(idx, 1)
            global.shuuEpisodeQueue.push(item)
            finished = true
            await sleep(180_000)
          } else {
            removeQueueItem(item)
            finished = true
            // Queda pendiente: la marca del anime no avanza hasta que se
            // envíe y se reintenta tras el enfriamiento, sin perderse si
            // el bot se reinicia con el episodio en cola.
            if (!item.manual) registrarFallo(ep)
            try {
              await enviarConReintento(recipients[0], {
                text: `❌ Error enviando *${ep.titulo}* ep *${zeroPad(ep.epNum)}*:\n${err.message}`,
              })
            } catch (_) {}
          }
        }
      }
      global.shuuCurrentJob = null
      if (global.shuuEpisodeQueue.length) await sleep(QUEUE_DELAY_MS)
    }
  } finally {
    global.shuuCurrentJob = null
    global.shuuQueueRunning = false
  }
}

// Gancho para /nidl-all: cede el turno a los estrenos entre archivo y
// archivo y necesita poder disparar esta cola sin esperar al sondeo.
global.shuuProcesarCola = procesarCola

// ─── /shuu-all: todos los capítulos de un anime ───────────────────────────────
// Cola separada de la del notificador: descarga/envía de a uno con el
// mismo enviarEpisodio (tarjeta formato CID, MKV 1080p [[𝗖𝗜𝗗]],
// audios ja/latino/castellano, subs es-419/es-ES). Entre capítulo y
// capítulo cede el turno si el notificador tiene episodios nuevos en
// cola, así un estreno no queda detrás de una temporada completa ni
// se descarga en paralelo.

// Reparto de /shuu-all ACTIVADO por orden de CID (2026-12-24,
// «Activa para distribuir a los demás grupos»): invocado en el
// central carga la temporada completa ahí primero y después reenvía
// portada + documentos a los receptores sin volver a descargar.
// Fuera del central sigue solo al chat invocante.
const SHUU_ALL_REPARTIR = true

const ALL_DELAY_MS = 15_000

const loadAllSent = () => loadJson(ALL_SENT_FILE, {})
const saveAllSent = (data) => saveJson(ALL_SENT_FILE, data)

// Registro de enviados por grupo (clave "chat:animeId" → ["temp:núm"]):
// cada grupo lleva lo suyo, así un receptor que ya tenía capítulos los
// salta en el reenvío y re-ejecutar /shuu-all no duplica en ninguno.
function sentKeysDe(chatId, animeId) {
  return new Set(loadAllSent()[`${chatId}:${animeId}`] || [])
}

function registrarAllSent(chatId, animeId, epKey) {
  const sent = loadAllSent()
  const key = `${chatId}:${animeId}`
  sent[key] = sent[key] || []
  if (!sent[key].includes(epKey)) sent[key].push(epKey)
  saveAllSent(sent)
}

async function fetchAnimeShuu(texto) {
  let anime = null
  if (/^\d+$/.test(texto)) {
    const data = await httpGet(`${SHUU_URL}/api/anime/${encodeURIComponent(texto)}`, {
      headers: { accept: 'application/json' },
      responseType: 'json',
    }).catch(() => null)
    anime = data?.item || data
    return anime?.id ? anime : null
  }
  const data = await httpGet(`${SHUU_URL}/api/anime?search=${encodeURIComponent(texto)}&limit=5`, {
    headers: { accept: 'application/json' },
    responseType: 'json',
  })
  anime = (Array.isArray(data?.items) ? data.items : [])[0] || null
  if (!anime?.id) return null
  // La búsqueda solo trae id/título/portada/año/estado; la ficha
  // (GET /api/anime/<id>) trae además description (sinopsis en
  // inglés), format, season/seasonYear, episodesTotal, genres y
  // averageScore para la tarjeta inicial. Si la ficha falla, se
  // sigue con lo de la búsqueda.
  const ficha = await httpGet(`${SHUU_URL}/api/anime/${encodeURIComponent(anime.id)}`, {
    headers: { accept: 'application/json' },
    responseType: 'json',
    timeout: 10_000,
  }).catch(() => null)
  const detalle = ficha?.item || ficha
  return detalle?.id ? { ...anime, ...detalle } : anime
}

// ─── Tarjeta inicial de /shuu-all ─────────────────────────────────────────────
// Caption rica con la ficha de Shuu: tipo/estado/año, resolución,
// audios/subs de los capítulos a enviar, géneros y sinopsis en
// español (la de Shuu viene en inglés: se traduce con el mismo
// traductor del nombre de capítulo, Google con MyMemory de
// respaldo, recortada antes para no mandar un muro de texto).

const ESTADO_LABELS = {
  FINISHED: 'Finalizado', RELEASING: 'En emisión',
  NOT_YET_RELEASED: 'Próximamente', CANCELLED: 'Cancelado', HIATUS: 'En pausa',
}

const GENERO_ES = {
  Action: 'Acción', Adventure: 'Aventura', Comedy: 'Comedia', Drama: 'Drama',
  Ecchi: 'Ecchi', Fantasy: 'Fantasía', Horror: 'Terror', 'Mahou Shoujo': 'Mahou Shoujo',
  Mecha: 'Mecha', Music: 'Música', Mystery: 'Misterio', Psychological: 'Psicológico',
  Romance: 'Romance', 'Sci-Fi': 'Ciencia ficción', 'Slice of Life': 'Recuentos de la vida',
  Sports: 'Deportes', Supernatural: 'Sobrenatural', Thriller: 'Suspenso',
}

export function limpiarSinopsis(texto) {
  return String(texto || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/\(\s*Source:[^)]*\)/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
}

// Recorte sin cortar feo: última frase completa que quepa; si no
// hay, última palabra completa con «…».
export function recortarSinopsis(texto, max = 380) {
  const limpio = limpiarSinopsis(texto)
  if (limpio.length <= max) return limpio
  const corte = limpio.slice(0, max)
  const frase = Math.max(corte.lastIndexOf('. '), corte.lastIndexOf('! '), corte.lastIndexOf('? '))
  if (frase >= max * 0.5) return corte.slice(0, frase + 1)
  const palabra = corte.lastIndexOf(' ')
  return `${corte.slice(0, palabra > 0 ? palabra : max).trim()}…`
}

export async function traducirSinopsis(description) {
  const original = recortarSinopsis(description)
  if (!original) return null
  const cache = global.shuuSynopsisEsCache
  if (cache.has(original)) return cache.get(original)
  let resultado = null
  try {
    const res = await Promise.race([
      googleTranslate(original, { to: 'es', from: 'auto' }),
      sleep(12_000).then(() => { throw new Error('timeout') }),
    ])
    resultado = String(res?.text || '').trim() || null
  } catch (err) {
    console.warn(`[shuu-all] Google Translate falló para la sinopsis: ${err.message}`)
  }
  if (!resultado) {
    try {
      const data = await httpGet(
        `https://api.mymemory.translated.net/get?q=${encodeURIComponent(original)}&langpair=en|es`,
        { headers: { accept: 'application/json' }, responseType: 'json', timeout: 8000 },
      )
      if (data?.responseStatus === 200 && data?.responseData?.translatedText) {
        resultado = String(data.responseData.translatedText).trim() || null
      }
    } catch (err) {
      console.warn(`[shuu-all] MyMemory falló para la sinopsis: ${err.message}`)
    }
  }
  // Solo se cachea la traducción lograda: si ambos traductores
  // fallan (p. ej. 429), se muestra el original recortado y se
  // reintenta en el próximo /shuu-all.
  if (!resultado) return original
  resultado = recortarSinopsis(resultado)
  if (cache.size >= 300) cache.delete(cache.keys().next().value)
  cache.set(original, resultado)
  return resultado
}

// Caption inicial de /shuu-all en formato limpio (CID 2026-12-23):
// con «>» al inicio, capítulos solo el número que se enviará a ese
// grupo y sin líneas finales de reenvío/cancelación. Igual en
// central y receptores.
export function buildShuuAllCaption(anime, plan, { sinopsisEs = null } = {}) {
  const eventos = Array.isArray(plan?.eventos) ? plan.eventos : []
  const langs = new Set(eventos.flatMap((e) => e.langs || []))
  const audios = [
    langs.has('ja') ? 'japonés' : null,
    langs.has('es-419') ? 'latino' : null,
    langs.has('es-es') ? 'castellano' : null,
  ].filter(Boolean)
  if (!audios.length && langs.has('en')) audios.push('inglés')
  const subsLangs = [...new Set(eventos.flatMap((e) => e.subsLangs || []))]
  const subs = subsLangs.map((l) => (String(l).toLowerCase() === 'es-es' ? 'español castellano' : 'español latino'))
  const calidades = eventos
    .flatMap((e) => (e.versions || []).map((v) => parseInt(v.quality, 10)))
    .filter((n) => Number.isFinite(n) && n > 0)
  const resolucion = calidades.length ? `${Math.max(...calidades)}p` : '1080p'
  const tipoEstado = [
    formatLabel(anime.format),
    ESTADO_LABELS[String(anime.status || '').trim().toUpperCase()] || null,
    anime.seasonYear || anime.year || null,
  ].filter(Boolean).join(' · ')
  const generos = (Array.isArray(anime.genres) ? anime.genres : [])
    .map((g) => GENERO_ES[g] || g).filter(Boolean)
  const score = Number(anime.averageScore)
  const sinopsis = sinopsisEs ? recortarSinopsis(sinopsisEs) : null
  return [
    `> ❀ ᴛíᴛᴜʟᴏ » ${anime.title}`,
    `> ✰ ᴄᴀᴘíᴛᴜʟᴏs » ${eventos.length}`,
    tipoEstado ? `> ᗢ ᴛɪᴘᴏ » ${tipoEstado}` : null,
    `> ❒ ʀᴇsᴏʟᴜᴄɪóɴ » ${resolucion}`,
    audios.length ? `> ❍ ${audios.length > 1 ? 'ᴀᴜᴅɪᴏs' : 'ᴀᴜᴅɪᴏ'} » ${audios.join(' · ')}` : null,
    subs.length ? `> ⊞ ${subs.length > 1 ? 'sᴜʙs' : 'sᴜʙ'} » ${subs.join(' · ')}` : null,
    generos.length ? `> ✧ ɢéɴᴇʀᴏs » ${generos.join(' · ')}` : null,
    Number.isFinite(score) && score > 0 ? `> ✩ ᴘᴜɴᴛᴜᴀᴄɪóɴ » ${(score / 10).toFixed(1)}/10` : null,
    sinopsis ? `> ❖ sɪɴᴏᴘsɪs » ${sinopsis}` : null,
  ].filter(Boolean).join('\n')
}

// Plan puro de /shuu-all: episodios en orden con tipo elegible,
// saltando solo los registrados como enviados a ESE chat
// (sentKeys "temporada:número" de shuu_all_sent.json, donde también
// anota el notificador cada entrega real por grupo). Los vistos del
// notificador NO se usan aquí: incluyen la base sembrada al activar
// el central (capítulos viejos que nunca se enviaron al grupo), así
// que saltar por vistos dejaba temporadas enteras sin enviar
// (Tetsuryou, 2026-12-24: solo había llegado el ep. 12 y /shuu-all
// dijo «12 ya enviados»). Los episodios sin tipo elegible (p. ej.
// japonés sin subs en español ni doblaje) se cuentan aparte y no
// se encolan.
export function planShuuAll(anime, episodios, sentKeys = new Set()) {
  const ordenados = [...(Array.isArray(episodios) ? episodios : [])]
    .filter((ep) => Array.isArray(ep?.versions) && ep.versions.length)
    .sort((a, b) => (a.season || 1) - (b.season || 1) || a.number - b.number)
  const eventos = []
  let saltados = 0
  const sinTipo = []
  for (const ep of ordenados) {
    const [evento] = eventosDeEpisodio(anime, ep)
    if (!evento) { sinTipo.push(ep.number); continue }
    if (sentKeys.has(`${ep.season || 1}:${ep.number}`)) {
      saltados++
      continue
    }
    eventos.push(evento)
  }
  return { total: ordenados.length, eventos, saltados, sinTipo }
}

// Plan por grupo para el modo «central primero, luego reenvía»: cada
// grupo (central y receptores) salta lo que ya tiene según su propio
// registro en shuu_all_sent.json (incluye las entregas reales del
// notificador a ese grupo, anotadas al enviar).
export function planShuuAllGrupos(anime, episodios, sentKeysPorChat = {}) {
  const porChat = {}
  let total = 0
  let sinTipo = []
  for (const [chatId, sentKeys] of Object.entries(sentKeysPorChat)) {
    const plan = planShuuAll(anime, episodios, sentKeys)
    porChat[chatId] = plan
    total = plan.total
    sinTipo = plan.sinTipo
  }
  return { total, sinTipo, porChat }
}

async function esperarTurnoShuuAll(job) {
  while (!job.cancelado && (global.shuuQueueRunning || global.shuuEpisodeQueue.length)) {
    if (!global.shuuQueueRunning && global.shuuEpisodeQueue.length) {
      procesarCola().catch((err) => console.error(`[shuu-notify] Error en cola: ${err.message}`))
    }
    await sleep(5000)
  }
}

// Modo «central primero, luego reenvía» (orden de CID 2026-12-23):
// fase 1 descarga y envía todos los capítulos al chat invocante (el
// central) guardando la referencia de cada documento; fase 2, por
// cada receptor, portada con sinopsis y reenvío manual de cada
// documento en orden, sin volver a descargar. Fuera del central no
// hay receptores y queda solo la fase 1, como antes.
async function procesarShuuAll(job) {
  const { anime, eventos } = job
  const epKeyDe = (ep) => `${ep.season || 1}:${ep.epNum}`
  const cederTurno = () => {
    if (global.shuuEpisodeQueue.length) {
      procesarCola().catch((err) => console.error(`[shuu-notify] Error en cola: ${err.message}`))
    }
  }
  try {
    // ── Fase 1: central ──────────────────────────────────────────
    job.fase = 'central'
    job.grupoActual = job.chat
    for (const ep of eventos) {
      if (job.cancelado) break
      await esperarTurnoShuuAll(job)
      if (job.cancelado) break
      job.actual = ep.epNum
      global.shuuAllSending = true
      try {
        const item = {}
        await enviarEpisodio([job.chat], ep, item, { sinTarjeta: true })
        // Referencia del documento ya publicado en el central: es lo
        // que se reenvía a los receptores en la fase 2.
        job.centralDocs.push({ ep, epKey: epKeyDe(ep), msg: item.centralMessages?.documento || null })
        registrarAllSent(job.chat, anime.id, epKeyDe(ep))
        job.enviados++
      } catch (err) {
        job.fallos.push(ep.epNum)
        job.fallosCentralKeys.add(epKeyDe(ep))
        console.error(`[shuu-all] ${anime.title} ep ${ep.epNum} falló: ${err.message}`)
        await enviarConReintento(job.chat, {
          text: `> ❌ Capítulo *${zeroPad(ep.epNum)}* falló: ${err.message.slice(0, 180)}\n> Sigo con el siguiente.`,
        }).catch(() => {})
      } finally {
        global.shuuAllSending = false
      }
      cederTurno()
      if (!job.cancelado) await sleep(ALL_DELAY_MS)
    }

    // ── Fase 2: reenvío a receptores ─────────────────────────────
    if (!job.cancelado && job.receptores.length) {
      job.fase = 'reenvío'
      for (const chatId of job.receptores) {
        if (job.cancelado) break
        const pendientes = (job.planesPorChat[chatId]?.eventos || [])
          // Lo que falló en el central en esta corrida no se intenta
          // por receptor: se reintenta entero en el próximo /shuu-all.
          .filter((ep) => !job.fallosCentralKeys.has(epKeyDe(ep)))
        if (!pendientes.length) continue
        job.grupoActual = chatId
        job.actual = null
        await esperarTurnoShuuAll(job)
        if (job.cancelado) break
        // Portada con sinopsis primero, como en el central, con los
        // conteos de este grupo (lo que ya tenía se salta).
        const planGrupo = job.planesPorChat[chatId]
        const aviso = buildShuuAllCaption(anime, { ...planGrupo, eventos: pendientes }, {
          sinopsisEs: job.sinopsisEs,
        })
        global.shuuAllSending = true
        try {
          if (job.cover) {
            await enviarConReintento(chatId, { image: { url: job.cover }, caption: aviso })
              .catch(() => enviarConReintento(chatId, { text: aviso }))
          } else {
            await enviarConReintento(chatId, { text: aviso })
          }
        } catch (err) {
          console.warn(`[shuu-all] Portada a ${chatId} falló: ${err.message}`)
        } finally {
          global.shuuAllSending = false
        }
        for (const ep of pendientes) {
          if (job.cancelado) break
          await esperarTurnoShuuAll(job)
          if (job.cancelado) break
          job.actual = ep.epNum
          const doc = job.centralDocs.find((d) => d.epKey === epKeyDe(ep))
          global.shuuAllSending = true
          try {
            if (doc?.msg) {
              try {
                // Reenvío manual sin marca «Reenviado», el mismo
                // mecanismo de entregarParteA.
                await reenviarConReintento(chatId, doc.msg)
              } catch (err) {
                if (ES_ERROR_CONEXION.test(err.message)) throw err
                // Respaldo como entregarParteA (envío directo): el
                // archivo temporal ya se borró, así que toca
                // descargar de nuevo solo para este grupo.
                console.warn(`[shuu-all] Reenvío a ${chatId} no disponible; envío directo: ${err.message}`)
                await enviarEpisodio([chatId], ep, {}, { sinTarjeta: true })
              }
            } else {
              // El central ya lo tenía de una corrida anterior y no
              // hay referencia que reenviar: envío directo a este grupo.
              await enviarEpisodio([chatId], ep, {}, { sinTarjeta: true })
            }
            registrarAllSent(chatId, anime.id, epKeyDe(ep))
            job.reenviados++
          } catch (err) {
            job.fallosReenvio.push(ep.epNum)
            console.error(`[shuu-all] Reenvío ${anime.title} ep ${ep.epNum} a ${chatId} falló: ${err.message}`)
            await enviarConReintento(job.chat, {
              text: `> ❌ Reenvío del capítulo *${zeroPad(ep.epNum)}* a un grupo falló: ${err.message.slice(0, 180)}\n> Sigo con el siguiente.`,
            }).catch(() => {})
          } finally {
            global.shuuAllSending = false
          }
          cederTurno()
          if (!job.cancelado) await sleep(ALL_DELAY_MS)
        }
      }
    }
  } finally {
    global.shuuAllSending = false
    global.shuuAllJobs.delete(job.chat)
  }
  const parteReenvio = job.receptores.length
    ? `, reenviados *${job.reenviados}* a *${job.receptores.length}* grupo${job.receptores.length === 1 ? '' : 's'}${job.fallosReenvio.length ? `, fallaron reenvíos: ${job.fallosReenvio.join(', ')}` : ''}`
    : ''
  const resumen = job.cancelado
    ? `> 🛑 Cola cancelada. Enviados *${job.enviados}*, saltados *${job.saltados}*${parteReenvio}.`
    : `> ✅ Listo: *${anime.title}* — enviados *${job.enviados}*, saltados *${job.saltados}*${parteReenvio}${job.sinTipo.length ? `, sin subs/doblaje: ${job.sinTipo.join(', ')}` : ''}${job.fallos.length ? `, fallaron: ${job.fallos.join(', ')}` : ''}.`
  await enviarConReintento(job.chat, { text: resumen }).catch(() => {})
}

// ─── Revisión: recientes en emisión → eventos nuevos ─────────────────────────
// Solo se piden episodios de animes cuyo last_added_at cambió desde la
// última revisión (registro por revisión en __anime), para no golpear la
// API con ~47 fichas cada pocos minutos.

// La marca de un anime solo avanza cuando ya no queda nada pendiente de
// él: el detalle muestra el episodio más reciente con un tipo elegible
// (sub/lat/cas) y todo evento elegible ya se envió (está en vistos).
// Shuu puede anunciar el episodio en recently-added antes de que el
// detalle traiga la versión o los subs en español; si la marca avanzara
// en ese momento, el episodio quedaría descartado para siempre (Mahou
// ep. 12, 2026-12-21). Y si avanzara al detectarlo, un reinicio con el
// episodio en cola (la cola vive en memoria) o un fallo de descarga lo
// perdería igual, porque nunca se volvería a revisar ese anime.
// Pasadas 24 h sin tipo elegible se avanza igual para no revisar el
// mismo anime en cada ciclo indefinidamente.
export function marcaDebeAvanzar(anime, episodios, eventos, ahora = Date.now(), seenIds = null) {
  if (seenIds && eventos.some((e) => e.ids.some((id) => !seenIds.has(id)))) return false
  const latest = Number(anime?.latest_episode)
  if (!Number.isFinite(latest) || latest <= 0) return true
  if (eventos.some((e) => Number(e.epNum) === latest)) return true
  const agregado = Date.parse(anime?.last_added_at || '')
  return Number.isFinite(agregado) && ahora - agregado > 24 * 60 * 60 * 1000
}

async function recolectarEventos({ registrarBase = false } = {}) {
  const recientes = await fetchRecientes()
  const state = loadState()
  const conocidos = state.__anime || {}
  const centralChatId = getCentralChatId(state)
  const seenIds = centralChatId ? new Set(seenDelCentral(centralChatId).ids) : null
  const eventos = []
  const vistosAnime = { ...conocidos }
  for (const anime of recientes) {
    const marca = `${anime.last_added_at || ''}|${anime.latest_episode || ''}`
    if (!registrarBase && conocidos[anime.id] === marca) continue
    let episodios = []
    try {
      episodios = await fetchEpisodios(anime.id)
    } catch (err) {
      // Sin detalle no se avanza la marca: se reintenta en el próximo ciclo.
      console.warn(`[shuu-notify] ${new Date().toISOString()} Episodios de ${anime.slug} fallaron: ${err.message}`)
      continue
    }
    const eventosAnime = episodios.flatMap((ep) => eventosDeEpisodio(anime, ep))
    eventos.push(...eventosAnime)
    if (registrarBase || marcaDebeAvanzar(anime, episodios, eventosAnime, Date.now(), seenIds)) {
      vistosAnime[anime.id] = marca
    } else {
      const latest = episodios.find((ep) => Number(ep.number) === Number(anime.latest_episode))
      const detalle = latest
        ? (latest.versions || []).map((v) => `${v.language}[${v.subtitles || ''}]`).join(' ')
        : 'sin episodio en el detalle'
      console.log(`[shuu-notify] ${new Date().toISOString()} Marca sin avanzar (pendiente de enviar o sin tipo elegible), se reintenta: ${anime.title} ep ${anime.latest_episode} (${detalle})`)
    }
  }
  state.__anime = vistosAnime
  saveState(state)
  // Orden viejo→nuevo: por anime y número de episodio ascendente.
  eventos.sort((a, b) => (a.animeId - b.animeId) || (a.season - b.season) || (a.epNum - b.epNum))
  return { recientes, eventos }
}

async function checkNuevosEpisodios(_chatId, { throwOnError = false } = {}) {
  const centralChatId = getCentralChatId()
  if (!centralChatId) return { skipped: true, queued: 0, noCentral: true }
  if (global.shuuCheckingChats.has(centralChatId)) return { skipped: true, queued: 0 }
  global.shuuCheckingChats.add(centralChatId)
  try {
    let eventos = []
    try {
      ;({ eventos } = await recolectarEventos())
      global.shuuLastCheckAt = Date.now()
      global.shuuLastError = null
      global.shuuFailStreak = 0
      console.log(`[shuu-notify] ${new Date().toISOString()} Revisión OK: ${eventos.length} eventos candidatos (central: ${centralChatId})`)
    } catch (err) {
      global.shuuLastCheckAt = Date.now()
      global.shuuLastError = { message: err.message, at: Date.now() }
      global.shuuFailStreak = (global.shuuFailStreak || 0) + 1
      console.warn(`[shuu-notify] Chequeo falló (${global.shuuFailStreak} seguidos): ${err.message}`)
      if (global.shuuFailStreak === 5 && global.shuuConn) {
        try { await global.shuuConn.sendMessage(OWNER_JID, { text: `⚠️ shuu-notify lleva 5 revisiones fallando seguidas.\n> ${err.message}` }) } catch (_) {}
      }
      if (throwOnError) throw err
      return { skipped: false, queued: 0 }
    }

    if (!eventos.length) return { skipped: false, queued: 0 }
    const { seen, ids } = seenDelCentral(centralChatId)
    if (!Array.isArray(seen[centralChatId]) && !ids.length) {
      // Primer central sin base: registrar todo y no enviar nada viejo.
      seen[centralChatId] = eventos.flatMap((e) => e.ids).slice(-MAX_SEEN_PER_CHAT)
      saveSeen(seen)
      return { skipped: false, queued: 0 }
    }
    const seenSet = new Set(ids)
    const fallos = loadState().__fallos || {}
    const nuevos = []
    for (const ev of eventos) {
      // Tipos aún no vistos de este episodio: si el subtitulado ya se
      // envió y ahora llegó el latino, el evento nuevo es solo el latino.
      const tiposNuevos = ev.tipos.filter((t) => !seenSet.has(`shuu:${ev.animeId}:${ev.season}:${ev.epNum}:${t}`))
      if (!tiposNuevos.length) continue
      const item = {
        ...ev,
        tipos: tiposNuevos,
        id: `shuu:${ev.animeId}:${ev.season}:${ev.epNum}:${tiposNuevos.join('+')}`,
        ids: tiposNuevos.map((t) => `shuu:${ev.animeId}:${ev.season}:${ev.epNum}:${t}`),
      }
      if (global.shuuQueuedIds.has(item.id)) continue
      const fallo = fallos[item.id]
      const falloAt = Number(typeof fallo === 'object' ? fallo?.at : fallo)
      if (Number.isFinite(falloAt) && Date.now() - falloAt < FALLO_COOLDOWN_MS) continue
      nuevos.push(item)
    }
    if (!nuevos.length) return { skipped: false, queued: 0 }

    if (nuevos.length > 1) {
      try {
        await enviarConReintento(centralChatId, {
          text: `📋 *${nuevos.length} episodios nuevos detectados*\n\n`
            + nuevos.map((e, i) => `${i + 1}. *${e.titulo}* — Ep ${zeroPad(e.epNum)} · ${etiquetaEvento(e.tipos)} [${SOURCE_LABEL}]`).join('\n')
            + '\n\n⏳ _Se descargarán una sola vez desde el grupo central..._',
        })
      } catch (_) {}
    }
    for (const ep of nuevos) {
      global.shuuEpisodeQueue.push({ chatId: centralChatId, ep, requeues: 0 })
      global.shuuQueuedIds.add(ep.id)
    }
    procesarCola().catch(() => {})
    return { skipped: false, queued: nuevos.length }
  } finally {
    global.shuuCheckingChats.delete(centralChatId)
  }
}

// ─── Programador y watchdog ───────────────────────────────────────────────────

function iniciarSondeoCentral(conn, intervalMin = getIntervalMin()) {
  if (conn) global.shuuConn = conn
  if (!getCentralChatId()) return
  if (global.shuuCentralTimer && global.shuuCentralTimerInterval === intervalMin) return
  if (global.shuuCentralTimer) clearTimeout(global.shuuCentralTimer)
  global.shuuCentralTimerInterval = intervalMin
  const tick = () => {
    if (socketVivo()) checkNuevosEpisodios().catch(() => {})
    const hora = new Date().getHours()
    const factor = (hora >= 1 && hora < 7) ? 3 : 1
    global.shuuCentralTimer = setTimeout(tick, intervalMin * factor * 60 * 1000)
    global.shuuCentralTimer.unref?.()
  }
  global.shuuCentralTimer = setTimeout(tick, intervalMin * 60 * 1000)
  global.shuuCentralTimer.unref?.()
}

function detenerSondeoCentral() {
  if (global.shuuCentralTimer) clearTimeout(global.shuuCentralTimer)
  global.shuuCentralTimer = null
  global.shuuCentralTimerInterval = 0
}

function iniciarNotificador(chatId, conn, intervalMin = null) {
  if (conn) global.shuuConn = conn
  const state = loadState()
  if (intervalMin) state.__config = { ...(state.__config || {}), intervalMin }
  const startedAt = state[chatId]?.startedAt || Date.now()
  state[chatId] = { intervalMin: getIntervalMin(state), startedAt }
  saveState(state)
  global.shuuActiveChats.set(chatId, { intervalMin: getIntervalMin(state), startedAt })
  iniciarSondeoCentral(conn, getIntervalMin(state))
}

function detenerNotificador(chatId) {
  global.shuuActiveChats.delete(chatId)
  const state = loadState()
  delete state[chatId]
  saveState(state)
  for (const item of [...global.shuuEpisodeQueue]) {
    if (item.manual && item.chatId === chatId) removeQueueItem(item)
    else if (Array.isArray(item.recipients)) item.recipients = item.recipients.filter((id) => id !== chatId)
  }
  if (!getCentralChatId(state)) detenerSondeoCentral()
}

function restaurarNotificadores(conn) {
  if (!conn) return
  const state = loadState()
  for (const chatId of getRecipientChatIds(state)) {
    if (!global.shuuActiveChats.has(chatId)) {
      global.shuuActiveChats.set(chatId, {
        intervalMin: getIntervalMin(state),
        startedAt: state[chatId]?.startedAt || Date.now(),
      })
    }
  }
  iniciarSondeoCentral(conn, getIntervalMin(state))
}

if (!IS_TEST_RUN) {
  if (global.shuuWatchdog) clearInterval(global.shuuWatchdog)
  global.shuuWatchdog = setInterval(() => restaurarNotificadores(global.shuuConn), 2 * 60 * 1000)
  global.shuuWatchdog.unref?.()
}

// ─── Handler de comandos ──────────────────────────────────────────────────────

// Activación con JID igual que tio-notify (tiostart <id_grupo>): el JID
// activa ese grupo desde cualquier chat; el primer grupo activado es el
// central y los siguientes reciben reenviado. La confirmación se manda
// solo al grupo central, no al chat donde se escribió el comando.
// Sin argumento, se activa el grupo actual. El ID se acepta con o sin
// @g.us, con guion y con puntuación pegada.
function parseGroupTargetId(rawToken) {
  const cleaned = String(rawToken || '').trim().replace(/^[`'"<>]+|[`'"<>.,;]+$/g, '')
  if (!cleaned) return null
  if (/^[0-9]+(?:-[0-9]+)?@g\.us$/i.test(cleaned)) return cleaned.toLowerCase()
  if (/^[0-9]{8,}-[0-9]{6,}$/.test(cleaned)) return `${cleaned}@g.us`
  if (/^[0-9]{12,}$/.test(cleaned)) return `${cleaned}@g.us`
  return null
}

function parseStartArgs(rawText) {
  const tokens = String(rawText || '').trim().split(/\s+/).filter(Boolean)
  let targetGroupId = null
  let minutesArg = null
  let invalidToken = null
  for (const token of tokens) {
    const groupId = parseGroupTargetId(token)
    if (groupId && !targetGroupId) { targetGroupId = groupId; continue }
    if (/^\d+$/.test(token) && minutesArg === null) { minutesArg = Number.parseInt(token, 10); continue }
    invalidToken = token
  }
  return { targetGroupId, minutesArg, invalidToken }
}

export function parseGroupJidArg(text) {
  return parseStartArgs(text).targetGroupId
}

const handler = async (m, { conn, text, usedPrefix, command }) => {
  if (conn) global.shuuConn = conn

  if (command === 'shuu-start') {
    const { targetGroupId, minutesArg, invalidToken } = parseStartArgs(text)
    if (invalidToken) {
      return m.reply(`❌ ID de grupo no válido: \`${invalidToken}\`\nUsa un ID de grupo terminado en \`@g.us\` (ej: \`${usedPrefix}shuu-start 120363407005218117@g.us\`).`)
    }
    const targetChat = targetGroupId || m.chat
    if (!targetChat.endsWith('@g.us')) {
      return m.reply(`⚠️ Usa *${usedPrefix}shuu-start* en un grupo o con el JID del grupo: *${usedPrefix}shuu-start 120363407005218117@g.us*\nEl primer grupo activado es el central.`)
    }
    const intervalArg = (Number.isInteger(minutesArg) && minutesArg >= 1 && minutesArg <= 60) ? minutesArg : null
    iniciarNotificador(targetChat, conn, intervalArg)
    // El central se resuelve DESPUÉS de activar: si este es el primer grupo,
    // él mismo pasa a ser el central. Como en tio-notify, con JID la
    // confirmación va solo al central, no al chat del comando.
    const centralChatId = getCentralChatId()
    const esCentral = targetChat === centralChatId
    const responseChatId = targetGroupId ? (centralChatId || m.chat) : m.chat
    const quoteOpt = responseChatId === m.chat ? { quoted: m } : {}

    // Base de vistos bajo el central si aún no tiene, como en tio-notify;
    // un grupo nuevo con central ya existente no marca nada como visto.
    let baseLine = ''
    if (centralChatId && !loadSeen()[centralChatId]) {
      try {
        const { eventos } = await recolectarEventos({ registrarBase: true })
        const { seen, ids } = seenDelCentral(centralChatId)
        const seenSet = new Set(ids)
        for (const ev of eventos) {
          for (const id of ev.ids) if (!seenSet.has(id)) { ids.push(id); seenSet.add(id) }
        }
        seen[centralChatId] = ids.slice(-MAX_SEEN_PER_CHAT)
        saveSeen(seen)
        baseLine = `\n📋 *${eventos.length}* episodios de Shuu registrados como base.\n> Solo los nuevos se enviarán.`
      } catch (err) {
        baseLine = `\n⚠️ Chequeo inicial falló: ${err.message}`
      }
    }

    await conn.sendMessage(responseChatId, {
      text: `✅ *Notificador Shuu activado*${targetChat !== responseChatId ? `\n👥 Grupo: \`${targetChat}\`` : ''}\n\n╭━━━━━━〔 📡 〕━━━━━━\n┃ ⏱️ Intervalo: *${getIntervalMin()} min*\n┃ 🇯🇵 ${SOURCE_LABEL} · subtitulado al día, latino/castellano al llegar\n┃ ${esCentral ? '🎯 *Este grupo es el central: aquí se publica primero cada episodio.*' : '📨 Ese grupo recibirá reenviado lo que se publique en el central.'}\n╰━━━━━━━━━━━━━━━━━━${baseLine}\n\n_Usa ${usedPrefix}shuu-stop para detener._`,
    }, quoteOpt)
    return
  }

  if (command === 'shuu-stop') {
    const rawArg = String(text || '').trim()
    const targetGroupId = rawArg ? parseGroupTargetId(rawArg) : null
    if (rawArg && !targetGroupId) {
      return m.reply(`❌ ID de grupo no válido: \`${rawArg}\`\nUsa un ID de grupo terminado en \`@g.us\` (ej: \`${usedPrefix}shuu-stop 120363407005218117@g.us\`).`)
    }
    const targetChat = targetGroupId || m.chat
    if (!getRecipientChatIds().includes(targetChat)) return m.reply(`ℹ️ El notificador no estaba activo en ${targetChat === m.chat ? 'este grupo' : `\`${targetChat}\``}.`)
    const eraCentral = targetChat === getCentralChatId()
    detenerNotificador(targetChat)
    const nuevoCentral = getCentralChatId()
    // Como en tio-notify: con JID la confirmación va solo al central
    // (al nuevo, si el detenido era el central); sin grupos, al chat.
    const responseChatId = targetGroupId ? (nuevoCentral || m.chat) : m.chat
    const quoteOpt = responseChatId === m.chat ? { quoted: m } : {}
    await conn.sendMessage(responseChatId, {
      text: `🛑 *Notificador detenido en ${targetChat === responseChatId ? 'este grupo' : `\`${targetChat}\``}.*${eraCentral && nuevoCentral ? `\n🎯 El grupo central ahora es \`${nuevoCentral}\`.` : eraCentral ? '\n🎯 Ya no queda ningún grupo central activo.' : ''}\n_Usa ${usedPrefix}shuu-start para reactivar._`,
    }, quoteOpt)
    return
  }

  if (command === 'shuu-status') {
    const recipients = getRecipientChatIds()
    const centralChatId = recipients[0] || null
    const active = recipients.includes(m.chat)
    const vistos = centralChatId ? seenDelCentral(centralChatId).ids.length : 0
    const job = global.shuuCurrentJob
    const lines = [
      '📡 *Estado Shuu*',
      '',
      active
        ? `✅ *Activo* — cada ${getIntervalMin()} min${m.chat === centralChatId ? ' · 🎯 *este grupo es el central*' : ' · 📨 recibe reenviado del central'}`
        : '🔴 *Inactivo en este grupo*',
      `👥 Grupos vinculados: *${recipients.length}*`,
      ...(recipients.length
        ? recipients.map((jid, idx) => `> ${idx === 0 ? '🎯 Central' : '📨 Receptor'}: \`${jid}\`${jid === m.chat ? ' ← este grupo' : ''}`)
        : ['> Ninguno: usa /shuu-start en un grupo o con su JID.']),
      '🌐 Cliente HTTP: *fetch nativo (directo, sin proxy)*',
      `📋 Cola: *${global.shuuEpisodeQueue.length}* pendiente(s)`,
      `🔵 Procesando: *${global.shuuQueueRunning ? 'Sí' : 'No'}*${job ? ` (${job.titulo} ep ${zeroPad(job.epNum)})` : ''}`,
      `👁️ Vistos (central): *${vistos}*`,
      global.shuuLastCheckAt ? `🕒 Último chequeo: *${formatClock(global.shuuLastCheckAt)}*` : null,
      global.shuuLastSent ? `🚀 Último envío: *${global.shuuLastSent.titulo}* ep ${zeroPad(global.shuuLastSent.epNum)}` : null,
      global.shuuLastError ? `⚠️ Último error: _${global.shuuLastError.message.slice(0, 180)}_` : null,
    ].filter((line) => line !== null)
    return m.reply(lines.join('\n'))
  }

  if (command === 'shuu-queue') {
    if (!global.shuuEpisodeQueue.length) return m.reply('✅ Cola vacía.')
    const lines = global.shuuEpisodeQueue.map((item, idx) =>
      `${idx + 1}. *${item.ep.titulo}* ep ${zeroPad(item.ep.epNum)} · ${etiquetaEvento(item.ep.tipos)}${item.manual ? ' (manual)' : ''}${item.chatId === m.chat ? ' ← central' : ''}`,
    )
    return m.reply(`📋 *Cola (${global.shuuEpisodeQueue.length}):*\n\n${lines.join('\n')}`)
  }

  if (command === 'shuu-flush') {
    const removed = global.shuuEpisodeQueue.filter((i) => !i.manual || i.chatId === m.chat)
    for (const item of removed) removeQueueItem(item)
    return m.reply(`🗑️ *${removed.length}* episodio(s) eliminado(s) de la cola.`)
  }

  if (command === 'shuu-unblock') {
    const estaba = global.shuuQueueRunning
    global.shuuQueueRunning = false
    global.shuuCurrentJob = null
    procesarCola().catch(() => {})
    return m.reply(`🔓 Cola desbloqueada${estaba ? ' (estaba trabada)' : ''}.`)
  }

  if (command === 'shuu-check') {
    await m.reply('🔍 Chequeando Shuu...')
    try {
      const result = await checkNuevosEpisodios(m.chat, { throwOnError: true })
      if (result.noCentral) return m.reply(`⚠️ No hay grupo central: usa *${usedPrefix}shuu-start* en un grupo primero.`)
      if (result.skipped) return m.reply('⏳ Ya hay un chequeo en curso.')
      if (!result.queued) return m.reply('✅ Sin episodios nuevos.')
    } catch (err) {
      return m.reply(`❌ Error al chequear Shuu:\n${err.message}`)
    }
    return
  }

  if (command === 'shuu-interval') {
    const min = parseInt(text?.trim(), 10)
    if (Number.isNaN(min) || min < 1 || min > 60) {
      return m.reply(`❌ Número entre *1* y *60*.\nEj: ${usedPrefix}shuu-interval 3`)
    }
    if (!getRecipientChatIds().includes(m.chat)) return m.reply(`⚠️ Usa *${usedPrefix}shuu-start* primero.`)
    iniciarNotificador(m.chat, conn, min)
    return m.reply(`⏱️ Intervalo del sondeo central actualizado a *${min} minutos*.`)
  }

  if (command === 'shuu-all') {
    const texto = String(text || '').trim()
    if (/^(stop|parar|cancelar)$/i.test(texto)) {
      const job = global.shuuAllJobs.get(m.chat)
      if (!job) return m.reply('> ℹ️ No hay cola de shuu-all en este chat.')
      job.cancelado = true
      return m.reply('> 🛑 Cancelando… termina el capítulo o documento en curso y para.')
    }
    if (/^(status|estado)$/i.test(texto)) {
      const job = global.shuuAllJobs.get(m.chat)
      if (!job) return m.reply('> ℹ️ No hay cola de shuu-all en este chat.')
      const fase = job.fase === 'reenvío'
        ? `reenvío a grupo *${job.receptores.indexOf(job.grupoActual) + 1}/${job.receptores.length}*, reenviados *${job.reenviados}/${job.totalReenvio}*`
        : `central, enviados *${job.enviados}/${job.eventos.length}*`
      return m.reply(`> 📡 *${job.anime.title}*: fase ${fase}, va por el capítulo *${job.actual ?? '—'}*, saltados *${job.saltados}*${job.fallos.length ? `, fallaron: ${job.fallos.join(', ')}` : ''}${job.fallosReenvio?.length ? `, fallaron reenvíos: ${job.fallosReenvio.join(', ')}` : ''}.`)
    }
    if (!texto) return m.reply(`> Uso: *${usedPrefix}shuu-all <nombre o id>*`)
    if (global.shuuAllJobs.has(m.chat)) {
      return m.reply(`> ⏳ Ya hay una cola de shuu-all en este chat. Cancela con *${usedPrefix}shuu-all stop*`)
    }
    let anime
    let episodios
    try {
      anime = await fetchAnimeShuu(texto)
      if (!anime) return m.reply('> ❌ No encontré ese anime en Shuu.')
      episodios = await fetchEpisodios(anime.id)
    } catch (err) {
      return m.reply(`> ❌ Error al buscar en Shuu: ${err.message}`)
    }
    if ([...global.shuuAllJobs.values()].some((j) => String(j.anime.id) === String(anime.id))) {
      return m.reply(`> ⏳ *${anime.title}* ya se está enviando en otra cola de shuu-all.`)
    }
    // Reparto activado (CID 2026-12-24): desde el central, modo
    // «central primero, luego reenvía» a los receptores; fuera del
    // central, solo al chat invocante.
    const centralChatId = getCentralChatId()
    const esCentral = Boolean(centralChatId) && m.chat === centralChatId
    const recipients = SHUU_ALL_REPARTIR && esCentral ? getRecipientChatIds() : [m.chat]
    const receptores = recipients.slice(1)
    const sentKeysPorChat = Object.fromEntries(
      recipients.map((chatId) => [chatId, sentKeysDe(chatId, anime.id)]),
    )
    const { total, sinTipo, porChat } = planShuuAllGrupos(anime, episodios, sentKeysPorChat)
    const plan = porChat[m.chat]
    if (!total) return m.reply(`> ❌ *${anime.title}* no tiene capítulos en Shuu.`)
    const totalReenvio = receptores.reduce((n, chatId) => n + porChat[chatId].eventos.length, 0)
    if (!plan.eventos.length && !totalReenvio) {
      return m.reply(`> ℹ️ *${anime.title}*: nada que enviar (${total} capítulos, ${plan.saltados} ya enviados${sinTipo.length ? `, ${sinTipo.length} sin subs/doblaje` : ''}).`)
    }
    const job = {
      chat: m.chat, anime, eventos: plan.eventos, recipients, receptores,
      planesPorChat: porChat, totalReenvio,
      enviados: 0, reenviados: 0, saltados: plan.saltados, sinTipo,
      fallos: [], fallosReenvio: [], fallosCentralKeys: new Set(),
      centralDocs: [], fase: 'central', grupoActual: m.chat,
      actual: null, cancelado: false,
      usedPrefix, sinopsisEs: null, cover: null,
    }
    global.shuuAllJobs.set(m.chat, job)
    const sinopsisEs = await traducirSinopsis(anime.description).catch(() => null)
    job.sinopsisEs = sinopsisEs
    const aviso = buildShuuAllCaption(anime, plan, { sinopsisEs })
    const cover = urlAbsolutaShuu(anime.coverImage || anime.cover_image)
    job.cover = cover
    if (cover) {
      await conn.sendMessage(m.chat, { image: { url: cover }, caption: aviso }, { quoted: m })
        .catch(() => m.reply(aviso))
    } else {
      await m.reply(aviso)
    }
    procesarShuuAll(job).catch((err) => console.error(`[shuu-all] Error: ${err.message}`))
    return
  }

  if (command === 'shuu-example') {
    const raw = text?.trim() || ''
    const num = parseInt(raw, 10)

    let lista
    try {
      lista = await fetchEventosRecientesEjemplo(10)
    } catch (err) {
      return m.reply(`❌ Error: ${err.message}`)
    }
    if (!lista.length) return m.reply('❌ Sin episodios disponibles.')

    // Sin número: lista de los 10 más recientes para elegir episodio y
    // variante (con botones en móvil, como tioexample/dbsexample).
    if (!raw) {
      const top = lista.slice(0, 10)
      const textoLista = `📋 *${top.length} episodios más recientes (Shuu):*\n\n`
        + top.map((e, i) => `${i + 1}. *${e.titulo}* — Ep ${zeroPad(e.epNum)} · ${etiquetaVariantes(e.tipos)}`).join('\n')
        + `\n\n👉 Para enviar uno, usa *${usedPrefix}shuu-example <número>*\nEj: *${usedPrefix}shuu-example 3* envía el #3 de la lista.`
      let isMobile = true
      try { const device = getDevice(m.key.id); isMobile = device !== 'desktop' && device !== 'web' } catch { /* por defecto botones */ }
      if (isMobile) {
        try {
          const interactiveMessage = {
            body: { text: `📋 *${top.length} episodios más recientes (Shuu):*\n\nToca un episodio para enviarlo.` },
            footer: { text: `${global.wm || 'Rikka-TakaradaMD'}` },
            header: { title: '*Shuu*', hasMediaAttachment: false },
            nativeFlowMessage: {
              buttons: [{
                name: 'single_select',
                buttonParamsJson: JSON.stringify({
                  title: 'Elegir episodio',
                  sections: [{
                    title: 'Más recientes',
                    highlight_label: '',
                    rows: top.map((e, i) => ({
                      header: `${e.titulo}`.substring(0, 60),
                      title: `Episodio ${zeroPad(e.epNum)} · ${etiquetaVariantes(e.tipos)}`,
                      description: 'Toca para enviar este episodio',
                      id: `${usedPrefix}shuu-example ${i + 1}`,
                    })),
                  }],
                }),
              }],
              messageParamsJson: '',
            },
          }
          const msg = generateWAMessageFromContent(
            m.chat,
            { viewOnceMessage: { message: { messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 }, interactiveMessage } } },
            { userJid: conn.user?.id, quoted: m },
          )
          await conn.relayMessage(m.chat, msg.message, { messageId: msg.key.id })
          return
        } catch (err) { console.error(`[shuu-notify] Error al enviar lista con botones: ${err.message}`) }
      }
      return m.reply(textoLista)
    }

    // Con número (o al tocar un botón): envía solo ese episodio.
    if (!Number.isInteger(num) || num < 1 || num > 10) return m.reply(`❌ Usa un número del *1* al *10*.\nEj: *${usedPrefix}shuu-example 3*`)
    const ep = lista[num - 1]
    if (!ep) return m.reply(`❌ No hay episodio #${num} en la lista de los 10 más recientes.`)
    const key = `${m.chat}:${ep.id}`
    if (global.shuuQueuedIds.has(key)) return m.reply(`⏳ *${ep.titulo}* — Ep ${zeroPad(ep.epNum)} ya está en cola.`)
    const recipients = m.chat === getCentralChatId() ? getRecipientChatIds() : [m.chat]
    global.shuuEpisodeQueue.push({ chatId: m.chat, ep, requeues: 0, manual: true, recipients })
    global.shuuQueuedIds.add(key)
    await m.reply(`📤 Enviando *${ep.titulo}* — Ep ${zeroPad(ep.epNum)} · ${etiquetaVariantes(ep.tipos)}...`)
    procesarCola().catch((err) => console.error(`[shuu-notify] Error en shuu-example: ${err.message}`))
    return
  }
}

handler.command = /^(shuu-start|shuu-stop|shuu-status|shuu-check|shuu-queue|shuu-flush|shuu-unblock|shuu-interval|shuu-example|shuu-all)$/i
handler.tags = ['anime', 'notificaciones']
handler.help = [
  'shuu-start [min|JID grupo]',
  'shuu-stop [JID grupo]',
  'shuu-status',
  'shuu-check',
  'shuu-queue',
  'shuu-flush',
  'shuu-unblock',
  'shuu-interval <min>',
  'shuu-example [número]',
  'shuu-all <nombre|id>',
  'shuu-all stop|status',
]
handler.before = async (_m, { conn }) => {
  if (conn) global.shuuConn = conn
  restaurarNotificadores(conn)
}

export default handler
