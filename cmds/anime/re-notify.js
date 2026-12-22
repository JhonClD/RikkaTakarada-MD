// cmds/anime/re-notify.js — Notificador de nuevos episodios (Re:ANIME)
// Molde: jl-notify.js (comandos re-*, cola, vistos, imagen del episodio
// primero y portada MAL/AniList segunda, captions limpias con `>`,
// orden viejo→nuevo, intervalo x3 de madrugada,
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
// - Central dinámico como tioanime-notify: el primer grupo activado con
//   /re-start es el central; se descarga y publica solo ahí y la tarjeta y
//   el documento se reenvían a los demás grupos activados.

import * as cheerio from 'cheerio'
import { generateForwardMessageContent, generateWAMessageFromContent } from 'baileys'
import fs from 'node:fs'
import path from 'node:path'
import fsp from 'node:fs/promises'
import { DATA_DIR, TEMP_VIDEOS_DIR } from '../../src/funcion/paths.js'
import jpegThumbnailLibrary from '../../src/libraries/jpeg-thumbnail.cjs'
import { execFile } from 'node:child_process'
import googleTranslatePkg from '@vitalets/google-translate-api'
const { translate: googleTranslate } = googleTranslatePkg

const RE_URL = 'https://reanime.cz'
const ANILIST_URL = 'https://graphql.anilist.co'
const SOURCE_LABEL = 'Re:ANIME 🇯🇵'
const OWNER_JID = '51925092348@s.whatsapp.net'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36'

const HTTP_TIMEOUT_MS = 18_000
const DL_TIMEOUT_MS = 3 * 60 * 60 * 1000
const CHECK_INTERVAL_DEFAULT = 3 // minutos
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
global.reCentralTimer = global.reCentralTimer || null
global.reCentralTimerInterval = global.reCentralTimerInterval || 0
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
  return `${zeroPad(epNum)} ${seasonLabel}${safeFile(title)} (1080p) [[𝗖𝗜𝗗]].mkv`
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

// Reenvío manual del mensaje ya publicado en el central, como
// tioanime-notify/Crunchy-automatic: copyNForward del fork falla al preparar
// medios, así que se genera el contenido con generateForwardMessageContent
// (false = sin marca «Reenviado») y se entrega con relayMessage, sin volver
// a subir el archivo.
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

// Entrega una parte (tarjeta/documento) a todos los destinatarios: envío
// directo solo al central (recipients[0]) y reenvío manual a los demás. Si
// el reenvío falla por algo que no sea conexión, respaldo como
// Crunchy-automatic: envío directo de esa parte a ese grupo.
// `entregados` (Set de chatId) y `centralMsg` viven en el ítem de la cola
// para que un reintento no duplique lo que ya llegó.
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
          console.warn(`[re-notify] Reenvío central no disponible para ${chatId}; envío directo: ${err.message}`)
          await enviarConReintento(chatId, contenido)
        }
      } else {
        // Reintento parcial sin mensaje central guardado: directo para completar.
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
      // Sin publicación en el central no se sube directo a los demás:
      // se reintenta la parte entera desde la cola.
      if (chatId === centralChatId) break
    }
  }
  return fallidos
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

// Nombre del capítulo: viene en la lista de episodios embebida en la
// página watch (verificado 2026-12-20, Ace of the Diamond ep 11:
// episode_number:11,...,title:"Your Fighting Song"). Respaldo: el <h3>
// «ep-title» de esa misma lista («11. Your Fighting Song»).
export function parseEpisodeTitle(html, epNum) {
  const text = String(html || '')
  const target = Number(epNum)
  if (!target) return null
  // Título genérico («Episode 11») no aporta: queda solo el número.
  const util = (title) => (title && !/^(?:episode|episodio|cap[ií]tulo|ep)\.?\s*\d+$/i.test(title) ? title : null)
  for (const m of text.matchAll(/episode_number:(\d+),[^{}]*?title:"((?:\\.|[^"\\])*)"/g)) {
    if (Number(m[1]) !== target) continue
    try {
      const title = JSON.parse(`"${m[2]}"`).trim()
      if (util(title)) return util(title)
    } catch (_) {}
  }
  const $ = cheerio.load(text)
  let found = null
  $('h3.ep-title').each((_, el) => {
    if (found) return
    const num = Number($(el).find('.ep-title-num').text().replace(/\D/g, ''))
    if (num !== target) return
    const title = $(el).clone().find('.ep-title-num').remove().end().text().trim()
    if (util(title)) found = util(title)
  })
  return found
}

// Tipo (TV/TV Short/ONA…): el objeto anime embebido en la página watch
// trae el formato de AniList (type:"ANIME",format:"TV"). Si no viene,
// se pide a la API de AniList por ID; sin dato, la línea se omite.
const FORMAT_LABELS = {
  TV: 'TV', TV_SHORT: 'TV Short', ONA: 'ONA', OVA: 'OVA',
  MOVIE: 'Movie', SPECIAL: 'Special', MUSIC: 'Music',
}

export function formatLabel(format) {
  return FORMAT_LABELS[String(format || '').trim().toUpperCase()] || null
}

export function parseAnimeFormat(html) {
  return formatLabel(String(html || '').match(/type:"ANIME",format:"([A-Z_]+)"/)?.[1])
}

async function fetchAnimeFormat(anilist, html) {
  const embedded = parseAnimeFormat(html)
  if (embedded || !anilist) return embedded
  try {
    const res = await fetch(ANILIST_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': UA },
      body: JSON.stringify({
        query: 'query ($id: Int) { Media(id: $id, type: ANIME) { format } }',
        variables: { id: anilist },
      }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) return null
    const data = await res.json()
    return formatLabel(data?.data?.Media?.format)
  } catch (_) {
    return null
  }
}

// Subs en español con nombre corto para la caption de CID.
export function subsLabel(subs) {
  const labels = []
  for (const lang of subs || []) {
    let label = null
    if (/spanish.*(?:latin|latino)/i.test(lang)) label = 'español latino'
    else if (/spanish.*(?:european|castilian|spain)/i.test(lang)) label = 'español castellano'
    else if (/spanish/i.test(lang)) label = 'español'
    if (label && !labels.includes(label)) labels.push(label)
  }
  if (labels.length) return labels.join(' · ')
  return (subs || []).some((l) => /english/i.test(l)) ? 'inglés' : ''
}

// Nombre del capítulo en español (orden de CID): mismo traductor que
// search-animeinfo.js (@vitalets/google-translate-api, gratis), con
// MyMemory de respaldo y el original si todo falla. Caché en memoria.
const episodeTitleEsCache = new Map()
export async function traducirTituloCapitulo(title) {
  const original = String(title || '').trim()
  if (!original) return null
  if (episodeTitleEsCache.has(original)) return episodeTitleEsCache.get(original)
  let resultado = null
  try {
    const res = await googleTranslate(original, { to: 'es', from: 'auto' })
    resultado = String(res?.text || '').trim() || null
  } catch (err) {
    console.warn(`[re-notify] Google Translate falló para «${original}»: ${err.message}`)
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
      console.warn(`[re-notify] MyMemory falló para «${original}»: ${err.message}`)
    }
  }
  resultado = resultado || original
  if (episodeTitleEsCache.size >= 300) episodeTitleEsCache.delete(episodeTitleEsCache.keys().next().value)
  episodeTitleEsCache.set(original, resultado)
  return resultado
}

// Caption de la tarjeta, formato de CID (2026-12-20). Sin nombre de
// capítulo queda solo el número; sin tipo/audios/subs se omite la línea.
export function buildCaption({ titulo, epNum, episodeTitle, animeFormat, audio, subs }) {
  const subsText = subsLabel(subs)
  // Singular/plural según cuántos haya (orden de CID): 1 = ᴀᴜᴅɪᴏ/sᴜʙ.
  const audioLabel = audio && audio.split(' · ').length > 1 ? 'ᴀᴜᴅɪᴏs' : 'ᴀᴜᴅɪᴏ'
  const subsTag = subsText && subsText.split(' · ').length > 1 ? 'sᴜʙs' : 'sᴜʙ'
  return [
    `> ❀ ᴛíᴛᴜʟᴏ » ${titulo}`,
    `> ✰ ᴄᴀᴘɪᴛᴜʟᴏ » ${Number(epNum)}${episodeTitle ? ` | ${episodeTitle}` : ''}`,
    animeFormat ? `> ᗢ ᴛɪᴘᴏ » ${animeFormat}` : null,
    '> ❒ ʀᴇsᴏʟᴜᴄɪóɴ » *1080p*',
    audio ? `> ❍ ${audioLabel} » ${audio}` : null,
    subsText ? `> ⊞ ${subsTag} » ${subsText}` : null,
  ].filter(Boolean).join('\n')
}

// Imagen del episodio (orden de CID: prioridad sobre portada MAL/AniList):
// el cliente de la página watch pide /api/thumbnails/<anilistId>?mal=<malId>
// y recibe { success, thumbnails: { "<ep>": url } } con frames 1920x1080
// servidos por flixcloud (verificado 2026-12-20, Ace of the Diamond ep 11).
export function parseEpisodeThumbnail(data, epNum) {
  const url = data?.success ? data?.thumbnails?.[String(epNum)] : null
  return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null
}

async function fetchEpisodeThumbnail(anilist, mal, epNum, referer) {
  if (!anilist && !mal) return null
  try {
    const params = new URLSearchParams()
    if (mal) params.set('mal', String(mal))
    const data = await httpGet(
      `${RE_URL}/api/thumbnails/${anilist || 0}${params.toString() ? `?${params}` : ''}`,
      { headers: { accept: 'application/json', referer }, responseType: 'json', timeout: 12_000 },
    )
    return parseEpisodeThumbnail(data, epNum)
  } catch (_) {
    return null
  }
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
  const { servers } = await scrapeServidoresEImagenRE(ep)
  return servers
}

// Igual que scrapeServidoresRE pero aprovecha los IDs de la página watch
// para traer también la imagen del episodio sin otra descarga de la página.
async function scrapeServidoresEImagenRE(ep) {
  const html = await httpGet(ep.epUrl, { headers: { referer: `${RE_URL}/home` } })
  const { anilist, mal, currentEpisode } = parseWatchIds(html)
  const epNum = ep.epNum || currentEpisode
  if (!anilist && !mal) throw new Error('Sin ID AniList/MAL en la página del episodio')
  const params = new URLSearchParams()
  if (mal) params.set('mal', String(mal))
  const [data, episodeImageUrl, animeFormat] = await Promise.all([
    httpGet(
      `${RE_URL}/api/flix/${anilist || 0}/${epNum}${params.toString() ? `?${params}` : ''}`,
      { headers: { accept: 'application/json', referer: ep.epUrl }, responseType: 'json' },
    ),
    fetchEpisodeThumbnail(anilist, mal, epNum, ep.epUrl),
    fetchAnimeFormat(anilist, html),
  ])
  const servers = Array.isArray(data?.servers) ? data.servers : []
  return {
    episodeImageUrl,
    episodeTitle: parseEpisodeTitle(html, epNum),
    animeFormat,
    servers: ordenarServidores(servers.map((s) => ({
      nombre: s.serverName || 'HD',
      url: s.dataLink,
      kind: s.dataType || 'sub', // sub = audio japonés, dub = audio inglés
    })).filter((s) => s.url)),
  }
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

// Central dinámico, como tioanime-notify: el orden de claves del estado es
// el orden de activación; el primer grupo es el central. Detenerlo lo borra
// del estado y el siguiente grupo pasa a central; reactivarlo queda al final.
function getRecipientChatIds(state = loadState()) {
  return Object.keys(state).filter((chatId) => chatId !== '__config' && chatId.endsWith('@g.us'))
}
function getCentralChatId(state = loadState()) {
  return getRecipientChatIds(state)[0] || null
}
function getIntervalMin(state = loadState()) {
  const central = getCentralChatId(state)
  const configured = Number(state.__config?.intervalMin ?? state[central]?.intervalMin)
  return Number.isFinite(configured) && configured >= 1 && configured <= 60
    ? configured : CHECK_INTERVAL_DEFAULT
}
// La base de vistos vive bajo el central. Al cambiar el central se unen los
// vistos de los demás grupos para no reenviar episodios ya publicados.
function seenDelCentral(centralChatId) {
  const seen = loadSeen()
  const merged = new Set(Array.isArray(seen[centralChatId]) ? seen[centralChatId] : [])
  for (const [chatId, ids] of Object.entries(seen)) {
    if (chatId.endsWith('@g.us') && Array.isArray(ids)) for (const id of ids) merged.add(id)
  }
  return { seen, ids: [...merged].slice(-MAX_SEEN_PER_CHAT) }
}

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

// ─── Remux: audios base jpn+spa, subs base spa (orden de CID) ───────────────
// Inglés/chino solo entran si no hay ningún audio base; entre ellos manda el
// chino (solo chino+inglés → solo chino; solo inglés → inglés).
// Subs: inglés solo si no hay spa. Sin nada: primer audio, sin subs.
// mkvmerge -J identifica pistas; sin mkvmerge, ffprobe+ffmpeg -map.
// Si el remux falla, se envía el original.

const BASE_AUDIO_LANGS = new Set(['jpn', 'ja', 'spa', 'es'])
const CHINESE_LANGS = new Set(['zho', 'chi', 'zh'])
const ENGLISH_LANGS = new Set(['eng', 'en'])
const BASE_SUB_LANGS = new Set(['spa', 'es'])

export function selectTracks(tracks) {
  const norm = (l) => String(l || '').trim().toLowerCase()
  const audios = tracks.filter(t => t.type === 'audio')
  const pick = (list, langs) => list.filter(t => langs.has(norm(t.language)))

  let audio = pick(audios, BASE_AUDIO_LANGS)
  if (!audio.length) audio = pick(audios, CHINESE_LANGS)
  if (!audio.length) audio = pick(audios, ENGLISH_LANGS)
  if (!audio.length) audio = audios.slice(0, 1)

  const subtitles = tracks.filter(t => t.type === 'subtitles')
  let subs = pick(subtitles, BASE_SUB_LANGS)
  if (!subs.length) subs = pick(subtitles, ENGLISH_LANGS)

  return {
    audioIds: audio.map(t => t.id),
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

async function enviarEpisodio(recipients, ep, item = {}) {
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
  const { titulo, epNum, epUrl, imgUrl, slug = '' } = ep

  const { servers: srvs, episodeImageUrl, episodeTitle, animeFormat } = await scrapeServidoresEImagenRE(ep).catch((err) => {
    console.warn(`[re-notify] Servidores no disponibles para ${titulo} ep ${epNum}: ${err.message}`)
    return { servers: [], episodeImageUrl: null, episodeTitle: null, animeFormat: null }
  })
  const haySub = srvs.some((s) => s.kind === 'sub')
  const hayDub = srvs.some((s) => s.kind === 'dub')
  const audio = [haySub ? 'japonés' : null, hayDub ? 'inglés' : null].filter(Boolean).join(' · ')
  const subs = srvs.length ? await fetchSubtitleLanguages(srvs[0].url, epUrl) : []
  const subsEs = subs.filter((l) => /spanish/i.test(l))

  // Imagen de la tarjeta (orden de CID): primero la imagen del episodio de
  // Re:ANIME (frame 1920x1080), segunda portada MAL/AniList, luego la del sitio.
  let coverBuffer = null
  const descargarImagen = async (url) => {
    if (!url) return null
    const buf = await httpGet(url, { responseType: 'buffer', timeout: 10_000 })
    return Buffer.isBuffer(buf) && buf.length > 512 ? buf : null
  }
  try {
    coverBuffer = await descargarImagen(episodeImageUrl).catch(() => null)
    if (!coverBuffer) {
      const coverUrl = await getCover(titulo, slug, epNum) || imgUrl
      coverBuffer = await descargarImagen(coverUrl)
    }
  } catch (err) {
    console.warn(`[re-notify] No se pudo obtener la imagen de ${titulo}: ${err.message}`)
  }

  const episodeTitleEs = episodeTitle ? await traducirTituloCapitulo(episodeTitle).catch(() => episodeTitle) : null
  const caption = buildCaption({ titulo, epNum, episodeTitle: episodeTitleEs, animeFormat, audio, subs })
  const tarjeta = coverBuffer ? { image: coverBuffer, caption, hd: true } : { text: caption }
  // Portada como tio-notify: primero solo al central, antes de descargar;
  // a cada receptor le llega reenviada justo antes de su documento.
  fallidos.push(...await entregarParte([centralChatId], tarjeta, estadoTarjeta))
  guardarEstado()
  if (fallidos.some((f) => f.chatId === centralChatId)) {
    throw fallidos.find((f) => f.chatId === centralChatId).err
  }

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
      const documento = {
        document: { url: videoPath },
        fileName,
        mimetype: 'video/x-matroska',
        jpegThumbnail,
      }
      // Grupo por grupo como tio-notify: al receptor primero la portada
      // reenviada y enseguida el documento reenviado.
      for (const chatId of recipients) {
        if (chatId !== centralChatId) {
          const falloTarjeta = await entregarParteA(centralChatId, chatId, tarjeta, estadoTarjeta)
          if (falloTarjeta) fallidos.push(falloTarjeta)
          guardarEstado()
        }
        const falloDocumento = await entregarParteA(centralChatId, chatId, documento, estadoDocumento)
        if (falloDocumento) fallidos.push(falloDocumento)
        guardarEstado()
      }
    } catch (err) {
      console.warn(`[re-notify] Descarga falló para ${titulo} ep ${epNum}: ${err.message}`)
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    }
  }
  guardarEstado()
  if (fallidos.length) {
    const detalle = fallidos.map((f) => `${f.chatId}: ${f.err.message}`).join('; ')
    throw new Error(`Entrega parcial (${recipients.length - new Set(fallidos.map((f) => f.chatId)).size}/${recipients.length} grupos): ${detalle}`)
  }
  global.reLastSent = { titulo, epNum, at: Date.now(), sizeMB, recipientsCount: recipients.length }
  console.log(`[re-notify] 🚀 Enviado: ${titulo} ep ${epNum} (${sizeMB} MB, audio: ${audio || '?'}, subs ES: ${subsEs.length}, central: ${centralChatId}, grupos: ${recipients.length})`)
}

function queueKey(item) {
  // Automáticos: una sola cola central, la clave es el episodio.
  // Manuales (/re-example fuera del central): clave por chat.
  return item.manual ? `${item.chatId}:${item.ep.id}` : item.ep.id
}

function removeQueueItem(item) {
  const idx = global.reEpisodeQueue.indexOf(item)
  if (idx !== -1) global.reEpisodeQueue.splice(idx, 1)
  global.reQueuedIds.delete(queueKey(item))
}

async function procesarCola() {
  if (global.reQueueRunning || !global.reEpisodeQueue.length) return
  global.reQueueRunning = true
  try {
    while (global.reEpisodeQueue.length) {
      const item = global.reEpisodeQueue[0]
      const { ep } = item
      // Automáticos: destinatarios en vivo (un grupo detenido no recibe
      // aunque ya estuviera encolado; el central es recipients[0]).
      // Manuales: respetan su lista original.
      const recipients = item.manual ? (item.recipients ?? [item.chatId]) : getRecipientChatIds()
      if (!recipients.length) { removeQueueItem(item); continue }
      item.chatId = recipients[0]
      global.reCurrentJob = {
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
          global.reLastError = null

          // Vistos bajo el central; los manuales (/re-example) no marcan,
          // como en tio-notify.
          if (!item.manual) {
            const seenKey = getCentralChatId() || item.chatId
            const { seen, ids } = seenDelCentral(seenKey)
            if (!ids.includes(ep.id)) ids.push(ep.id)
            seen[seenKey] = ids.slice(-MAX_SEEN_PER_CHAT)
            saveSeen(seen)
          }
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
              // El aviso de error va solo al central, como en tio-notify.
              await enviarConReintento(recipients[0], {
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

// Un solo chequeo central, como tio-notify: no se revisa por grupo.
async function checkNuevosEpisodios(_chatId, { throwOnError = false } = {}) {
  const centralChatId = getCentralChatId()
  if (!centralChatId) return { skipped: true, queued: 0, noCentral: true }
  if (global.reCheckingChats.has(centralChatId)) return { skipped: true, queued: 0 }
  global.reCheckingChats.add(centralChatId)
  try {
    let lista = []
    try {
      lista = await fetchLatestEpisodesRE()
      global.reLastCheckAt = Date.now()
      global.reLastError = null
      global.reFailStreak = 0
      console.log(`[re-notify] Revisión OK: ${lista.length} episodios en portada (central: ${centralChatId})`)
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

    const { seen, ids } = seenDelCentral(centralChatId)
    if (!Array.isArray(seen[centralChatId]) && !ids.length) {
      // Primer central sin base: registrar la portada y no enviar nada viejo.
      seen[centralChatId] = lista.map((e) => e.id).slice(-MAX_SEEN_PER_CHAT)
      saveSeen(seen)
      return { skipped: false, queued: 0 }
    }
    const seenSet = new Set(ids)
    // Portada viene nuevo→viejo; se encola viejo→nuevo como en jk.
    const nuevos = lista.filter((e) => !seenSet.has(e.id) && !global.reQueuedIds.has(e.id)).reverse()
    if (!nuevos.length) return { skipped: false, queued: 0 }

    if (nuevos.length > 1) {
      try {
        // El resumen va solo al central, como en tio-notify.
        await enviarConReintento(centralChatId, {
          text: `📋 *${nuevos.length} episodios nuevos detectados*\n\n`
            + nuevos.map((e, i) => `${i + 1}. *${e.titulo}* — Ep ${zeroPad(e.epNum)} [${SOURCE_LABEL}]`).join('\n')
            + '\n\n⏳ _Se descargarán una sola vez desde el grupo central..._',
        })
      } catch (_) {}
    }

    for (const ep of nuevos) {
      global.reEpisodeQueue.push({ chatId: centralChatId, ep, requeues: 0 })
      global.reQueuedIds.add(ep.id)
    }
    procesarCola().catch(() => {})
    return { skipped: false, queued: nuevos.length }
  } finally {
    global.reCheckingChats.delete(centralChatId)
  }
}

// ─── Programador y watchdog ───────────────────────────────────────────────────
// Un solo sondeo central, como tio-notify: no hay timer por grupo.

function iniciarSondeoCentral(conn, intervalMin = getIntervalMin()) {
  if (conn) global.reConn = conn
  if (!getCentralChatId()) return
  if (global.reCentralTimer && global.reCentralTimerInterval === intervalMin) return
  if (global.reCentralTimer) clearTimeout(global.reCentralTimer)
  global.reCentralTimerInterval = intervalMin
  const tick = () => {
    if (socketVivo()) checkNuevosEpisodios().catch(() => {})
    const hora = new Date().getHours()
    const factor = (hora >= 1 && hora < 7) ? 3 : 1
    global.reCentralTimer = setTimeout(tick, intervalMin * factor * 60 * 1000)
    global.reCentralTimer.unref?.()
  }
  global.reCentralTimer = setTimeout(tick, intervalMin * 60 * 1000)
  global.reCentralTimer.unref?.()
}

function detenerSondeoCentral() {
  if (global.reCentralTimer) clearTimeout(global.reCentralTimer)
  global.reCentralTimer = null
  global.reCentralTimerInterval = 0
}

// Registra el grupo en el estado (el orden de claves es el orden de
// activación: el primero es el central) y asegura el sondeo central.
function iniciarNotificador(chatId, conn, intervalMin = null) {
  if (conn) global.reConn = conn
  const state = loadState()
  if (intervalMin) state.__config = { ...(state.__config || {}), intervalMin }
  const startedAt = state[chatId]?.startedAt || Date.now()
  state[chatId] = { intervalMin: getIntervalMin(state), startedAt }
  saveState(state)
  global.reActiveChats.set(chatId, { intervalMin: getIntervalMin(state), startedAt })
  iniciarSondeoCentral(conn, getIntervalMin(state))
}

function detenerNotificador(chatId) {
  global.reActiveChats.delete(chatId)
  const state = loadState()
  delete state[chatId]
  saveState(state)
  // Ítems manuales de ese chat fuera; los automáticos siguen hacia el
  // nuevo central (destinatarios en vivo al procesar).
  for (const item of [...global.reEpisodeQueue]) {
    if (item.manual && item.chatId === chatId) removeQueueItem(item)
    else if (Array.isArray(item.recipients)) item.recipients = item.recipients.filter((id) => id !== chatId)
  }
  if (!getCentralChatId(state)) detenerSondeoCentral()
}

function restaurarNotificadores(conn) {
  if (!conn) return
  const state = loadState()
  for (const chatId of getRecipientChatIds(state)) {
    if (!global.reActiveChats.has(chatId)) {
      global.reActiveChats.set(chatId, {
        intervalMin: getIntervalMin(state),
        startedAt: state[chatId]?.startedAt || Date.now(),
      })
    }
  }
  iniciarSondeoCentral(conn, getIntervalMin(state))
}

if (!IS_TEST_RUN) {
  if (global.reWatchdog) clearInterval(global.reWatchdog)
  global.reWatchdog = setInterval(() => restaurarNotificadores(global.reConn), 2 * 60 * 1000)
  global.reWatchdog.unref?.()
}

// ─── Handler de comandos ──────────────────────────────────────────────────────

// Activación con JID igual que tio-notify (tiostart <id_grupo>): el JID
// activa ese grupo desde cualquier chat; el primer grupo activado es el
// central y los siguientes reciben reenviado. La confirmación se manda
// solo al grupo central, no al chat donde se escribió el comando.
// Sin argumento, se activa el grupo actual.
function parseGroupTargetId(rawToken) {
  const cleaned = String(rawToken || '').trim().replace(/^[`'"<>]+|[`'"<>.,;]+$/g, '')
  if (!cleaned) return null
  if (/^[0-9]+(?:-[0-9]+)?@g\.us$/i.test(cleaned)) {
    return cleaned.toLowerCase()
  }
  if (/^[0-9]{8,}-[0-9]{6,}$/.test(cleaned)) {
    return `${cleaned}@g.us`
  }
  if (/^[0-9]{12,}$/.test(cleaned)) {
    return `${cleaned}@g.us`
  }
  return null
}

function parseStartArgs(rawText) {
  const tokens = String(rawText || '').trim().split(/\s+/).filter(Boolean)
  let targetGroupId = null
  let minutesArg = null
  let invalidToken = null

  for (const token of tokens) {
    const groupId = parseGroupTargetId(token)
    if (groupId && !targetGroupId) {
      targetGroupId = groupId
      continue
    }
    if (/^\d+$/.test(token) && minutesArg === null) {
      minutesArg = Number.parseInt(token, 10)
      continue
    }
    invalidToken = token
  }

  return { targetGroupId, minutesArg, invalidToken }
}

export function parseGroupJidArg(text) {
  return parseStartArgs(text).targetGroupId
}

const handler = async (m, { conn, text, usedPrefix, command }) => {
  if (conn) global.reConn = conn

  if (command === 're-start') {
    const { targetGroupId, minutesArg, invalidToken } = parseStartArgs(text)
    if (invalidToken) {
      return m.reply(`❌ ID de grupo no válido: \`${invalidToken}\`\nUsa un ID de grupo terminado en \`@g.us\` (ej: \`${usedPrefix}re-start 120363407005218117@g.us\`).`)
    }
    const targetChat = targetGroupId || m.chat
    if (!targetChat.endsWith('@g.us')) {
      return m.reply(`⚠️ Usa *${usedPrefix}re-start* en un grupo o con el JID del grupo: *${usedPrefix}re-start 120363407005218117@g.us*\nEl primer grupo activado es el central.`)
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
    // un grupo nuevo con central ya existente no marca la portada como vista.
    let baseLine = ''
    if (centralChatId && !loadSeen()[centralChatId]) {
      try {
        const lista = await fetchLatestEpisodesRE()
        const { seen, ids } = seenDelCentral(centralChatId)
        const seenSet = new Set(ids)
        for (const ep of lista) {
          if (!seenSet.has(ep.id)) { ids.push(ep.id); seenSet.add(ep.id) }
        }
        seen[centralChatId] = ids.slice(-MAX_SEEN_PER_CHAT)
        saveSeen(seen)
        baseLine = `\n📋 *${lista.length}* episodios de Re:ANIME registrados como base.\n> Solo los nuevos se enviarán.`
      } catch (err) {
        baseLine = `\n⚠️ Chequeo inicial falló: ${err.message}`
      }
    }

    await conn.sendMessage(responseChatId, {
      text: `✅ *Notificador Re:ANIME activado*${targetChat !== responseChatId ? `\n👥 Grupo: \`${targetChat}\`` : ''}\n\n╭━━━━━━〔 📡 〕━━━━━━\n┃ ⏱️ Intervalo: *${getIntervalMin()} min*\n┃ 🇯🇵 ${SOURCE_LABEL}\n┃ ${esCentral ? '🎯 *Este grupo es el central: aquí se publica primero cada episodio.*' : '📨 Ese grupo recibirá reenviado lo que se publique en el central.'}\n╰━━━━━━━━━━━━━━━━━━${baseLine}\n\n_Usa ${usedPrefix}re-stop para detener._`,
    }, quoteOpt)
    return
  }

  if (command === 're-stop') {
    const rawArg = String(text || '').trim()
    const targetGroupId = rawArg ? parseGroupTargetId(rawArg) : null
    if (rawArg && !targetGroupId) {
      return m.reply(`❌ ID de grupo no válido: \`${rawArg}\`\nUsa un ID de grupo terminado en \`@g.us\` (ej: \`${usedPrefix}re-stop 120363407005218117@g.us\`).`)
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
      text: `🛑 *Notificador detenido en ${targetChat === responseChatId ? 'este grupo' : `\`${targetChat}\``}.*${eraCentral && nuevoCentral ? `\n🎯 El grupo central ahora es \`${nuevoCentral}\`.` : eraCentral ? '\n🎯 Ya no queda ningún grupo central activo.' : ''}\n_Usa ${usedPrefix}re-start para reactivar._`,
    }, quoteOpt)
    return
  }

  if (command === 're-status') {
    const recipients = getRecipientChatIds()
    const centralChatId = recipients[0] || null
    const active = recipients.includes(m.chat)
    const vistos = centralChatId ? seenDelCentral(centralChatId).ids.length : 0
    const job = global.reCurrentJob
    const lines = [
      '📡 *Estado Re:ANIME*',
      '',
      active
        ? `✅ *Activo* — cada ${getIntervalMin()} min${m.chat === centralChatId ? ' · 🎯 *este grupo es el central*' : ' · 📨 recibe reenviado del central'}`
        : '🔴 *Inactivo en este grupo*',
      centralChatId ? `🎯 Central: \`${centralChatId}\`` : '🎯 Central: *ninguno*',
      `👥 Grupos activados: *${recipients.length}*`,
      '🌐 Cliente HTTP: *fetch nativo (directo, sin proxy)*',
      `📋 Cola: *${global.reEpisodeQueue.length}* pendiente(s)`,
      `🔵 Procesando: *${global.reQueueRunning ? 'Sí' : 'No'}*${job ? ` (${job.titulo} ep ${zeroPad(job.epNum)})` : ''}`,
      `👁️ Vistos (central): *${vistos}*`,
      global.reLastCheckAt ? `🕒 Último chequeo: *${formatClock(global.reLastCheckAt)}*` : null,
      global.reLastSent ? `🚀 Último envío: *${global.reLastSent.titulo}* ep ${zeroPad(global.reLastSent.epNum)}` : null,
      global.reLastError ? `⚠️ Último error: _${global.reLastError.message.slice(0, 180)}_` : null,
    ].filter((line) => line !== null)
    return m.reply(lines.join('\n'))
  }

  if (command === 're-queue') {
    if (!global.reEpisodeQueue.length) return m.reply('✅ Cola vacía.')
    const lines = global.reEpisodeQueue.map((item, idx) =>
      `${idx + 1}. *${item.ep.titulo}* ep ${zeroPad(item.ep.epNum)}${item.manual ? ' (manual)' : ''}${item.chatId === m.chat ? ' ← central' : ''}`,
    )
    return m.reply(`📋 *Cola (${global.reEpisodeQueue.length}):*\n\n${lines.join('\n')}`)
  }

  if (command === 're-flush') {
    // Cola automática central + manuales de este chat.
    const removed = global.reEpisodeQueue.filter((i) => !i.manual || i.chatId === m.chat)
    for (const item of removed) removeQueueItem(item)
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
      if (result.noCentral) return m.reply(`⚠️ No hay grupo central: usa *${usedPrefix}re-start* en un grupo primero.`)
      if (result.skipped) return m.reply('⏳ Ya hay un chequeo en curso.')
      if (!result.queued) return m.reply('✅ Sin episodios nuevos.')
    } catch (err) {
      return m.reply(`❌ Error al chequear Re:ANIME:\n${err.message}`)
    }
    return
  }

  if (command === 're-interval') {
    const min = parseInt(text?.trim(), 10)
    if (Number.isNaN(min) || min < 1 || min > 60) {
      return m.reply(`❌ Número entre *1* y *60*.\nEj: ${usedPrefix}re-interval 15`)
    }
    if (!getRecipientChatIds().includes(m.chat)) return m.reply(`⚠️ Usa *${usedPrefix}re-start* primero.`)
    iniciarNotificador(m.chat, conn, min)
    return m.reply(`⏱️ Intervalo del sondeo central actualizado a *${min} minutos*.`)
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
    // Como tioexample: desde el central se reparte a todos los grupos;
    // desde otro chat, solo a ese chat.
    const recipients = m.chat === getCentralChatId() ? getRecipientChatIds() : [m.chat]
    for (const ep of seleccion) {
      const key = `${m.chat}:${ep.id}`
      if (!global.reQueuedIds.has(key)) {
        global.reEpisodeQueue.push({ chatId: m.chat, ep, requeues: 0, manual: true, recipients })
        global.reQueuedIds.add(key)
      }
    }
    procesarCola().catch(() => {})
  }
}

handler.command = /^(re-start|re-stop|re-status|re-check|re-queue|re-flush|re-unblock|re-servers|re-interval|re-example)$/i
handler.tags = ['anime', 'notificaciones']
handler.help = [
  're-start [min|JID grupo]',
  're-stop [JID grupo]',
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
