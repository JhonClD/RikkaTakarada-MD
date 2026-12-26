// cmds/anime/nidl-all.js — Temporada completa con los descargadores
// de /nidl (orden de CID 2026-12-25): tipo /shuu-all pero SUB desde
// VerAnimes y Latino/Castellano desde LatAnime, SEPARADOS (un archivo
// por idioma, sin fusionar audios). Por capítulo primero SUB y luego
// el doblaje; si falta un idioma en un capítulo se salta ese idioma y
// se anota en el resumen, sin frenar la cola.
//
// - /ver-all <anime> [T2]  (SUB desde VerAnimes)
// - /lat-all <anime> [T2]  (Latino desde LatAnime; cast|ambos opcional)
// - /mono-all <anime> [T2] (SUB desde MonosChinos, catálogo viejo+nuevo;
//   variante 'mono' en el registro, separada del 'sub' de VerAnimes)
// - /ver-all stop|status · /lat-all stop|status · /mono-all stop|status
// - Portada inicial y documentos con caption limpia «>» en cada línea,
//   sin emojis en la caption de descarga (estilo CID).
// - Registro propio src/database/nidl_all_sent.json por
//   chat+anime+temporada, claves "ep:variante": al re-ejecutar salta
//   solo lo ya enviado a ESE chat; se registra tras envío confirmado.
// - Cede turno a los estrenos de shuu-notify entre archivo y archivo
//   (global.shuuQueueRunning / global.shuuEpisodeQueue; durante la
//   descarga/envío marca global.shuuAllSending para que el
//   notificador no descargue en paralelo, igual que /shuu-all).
// - Invocado en el central de shuu (shuu_state.json, primer grupo
//   @g.us activado): fase 1 todo al central guardando la referencia de
//   cada documento, fase 2 reenvío portada+documentos a los receptores
//   sin re-descargar (envío directo de respaldo si el reenvío no está
//   disponible o el central ya lo tenía de una corrida anterior).
//   Fuera del central, solo al chat invocante.

import { generateForwardMessageContent, generateWAMessageFromContent } from 'baileys'
import fs from 'node:fs'
import path from 'node:path'
import { loadEnv } from '../../src/funcion/env.js'
import { DATA_DIR } from '../../src/funcion/paths.js'
import veranimes from '../../src/libraries/veranimes.cjs'
import latanime from '../../src/libraries/latanime.cjs'
import monoschinos from '../../src/libraries/monoschinos.cjs'
import nidlDownloader from '../../src/libraries/nidl-download.cjs'
import jpegThumbnailLibrary from '../../src/libraries/jpeg-thumbnail.cjs'
import createTerminalLogger from '../../src/libraries/terminal-log.cjs'
import { baseSeries, seasonNumber, seriesKey, languageFromText, normalize, clean } from './nidl.js'

loadEnv()

const SENT_FILE = path.join(DATA_DIR, 'nidl_all_sent.json')
const SHUU_STATE_FILE = path.join(DATA_DIR, 'shuu_state.json')
const DELAY_MS = 15_000
const PROVIDER_API_KEYS = {
  upnShare: process.env.UPN_SHARE_API_KEY || '',
  voe: process.env.VOE_API_KEY || '',
  byse: process.env.BYSE_API_KEY || '',
  oneFichier: process.env.ONE_FICHIER_API_KEY || '',
}

const VARIANTES = {
  sub: {
    key: 'sub', etiqueta: 'SUB', audio: 'Japonés (SUB)', fuente: 'VerAnimes',
    lib: veranimes, downloadVariant: 'SUB', dubLang: null, sufijoArchivo: 'SUB',
  },
  lat: {
    key: 'lat', etiqueta: 'Latino', audio: 'Español Latino', fuente: 'LatAnime',
    lib: latanime, downloadVariant: 'DUB', dubLang: 'latino', sufijoArchivo: 'Latino',
    // Orden de CID (2026-12-25): en /lat-all estos servidores primero.
    serverPriority: ['mediafire', 'mega', 'gofile'],
  },
  mono: {
    key: 'mono', etiqueta: 'SUB', audio: 'Japonés (SUB)', fuente: 'MonosChinos',
    lib: monoschinos, downloadVariant: 'SUB', dubLang: null, sufijoArchivo: 'Mono',
  },
  cast: {
    key: 'cast', etiqueta: 'Castellano', audio: 'Español Castellano', fuente: 'LatAnime',
    lib: latanime, downloadVariant: 'DUB', dubLang: 'castellano', sufijoArchivo: 'Castellano',
  },
}

global.nidlAllJobs = global.nidlAllJobs || new Map() // chat -> job /nidl-all
global.nidlAllConn = global.nidlAllConn || null
global.shuuEpisodeQueue = global.shuuEpisodeQueue || []
global.shuuQueueRunning = global.shuuQueueRunning || false

const terminalLog = createTerminalLogger('NIDL-ALL')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const zeroPad = (n) => String(Number(n) || 0).padStart(2, '0')

// ─── Argumentos ───────────────────────────────────────────────────────────────
// /ver-all, /lat-all y /mono-all <anime> [T2] [sub|lat|cast|mono|ambos];
// el comando fija el idioma por defecto (ver-all=SUB VerAnimes,
// lat-all=Latino, mono-all=SUB MonosChinos) y un token
// de idioma al final lo puede cambiar. Temporada e idioma pueden ir
// en cualquier orden al final, también pegados («T2lat»).
export function parseNidlAllArgs(text, variantesDefault = ['sub']) {
  const raw = String(text || '').trim()
  if (/^(stop|parar|cancelar)$/i.test(raw)) return { accion: 'stop' }
  if (/^(status|estado)$/i.test(raw)) return { accion: 'status' }
  const tokens = []
  for (const token of raw.split(/\s+/).filter(Boolean)) {
    const pegado = token.match(/^([ts]\d+)(sub|lat|cast|mono|ambos|latino|castellano|dub)$/i)
    if (pegado) tokens.push(pegado[1], pegado[2])
    else tokens.push(token)
  }
  let season = null
  let variantes = null
  let changed = true
  while (tokens.length && changed) {
    changed = false
    const token = tokens[tokens.length - 1].replace(/^\[|\]$/g, '').replace(/^\(|\)$/g, '')
    if (variantes == null && /^(sub|lat|cast|mono|ambos|latino|castellano|dub)$/i.test(token)) {
      const t = token.toLowerCase()
      variantes = t === 'ambos' ? ['sub', 'lat']
        : t === 'mono' ? ['mono']
          : t === 'sub' ? ['sub']
          : t === 'cast' || t === 'castellano' ? ['cast']
            : ['lat'] // lat / latino / dub
      tokens.pop()
      changed = true
    } else if (season == null && /^[ts]\d+$/i.test(token)) {
      season = Number(token.slice(1))
      tokens.pop()
      changed = true
    }
  }
  return { accion: 'enviar', query: tokens.join(' ').trim(), season, variantes: variantes || variantesDefault }
}

// ─── Plan puro ────────────────────────────────────────────────────────────────
// episodiosPorVariante: { sub: Map<num, ep>|null, lat: ... } (null = la
// serie no se encontró en ese idioma). sentKeys: Set "ep:variante" ya
// enviados a ESE chat. Devuelve tareas en orden (capítulo ascendente;
// por capítulo, el orden de `variantes`: SUB primero, luego doblaje),
// saltados por registro y capítulos sin ese idioma.
export function planNidlAll(episodiosPorVariante, variantes, sentKeys = new Set()) {
  const numeros = new Set()
  for (const variante of variantes) {
    const eps = episodiosPorVariante?.[variante]
    if (eps) for (const num of eps.keys()) numeros.add(num)
  }
  const ordenados = [...numeros].sort((a, b) => a - b)
  const tareas = []
  const sinIdioma = []
  let saltados = 0
  for (const num of ordenados) {
    for (const variante of variantes) {
      const eps = episodiosPorVariante?.[variante]
      if (!eps) continue // serie ausente en ese idioma: se cuenta aparte
      const ep = eps.get(num)
      if (!ep) { sinIdioma.push(`${num}:${variante}`); continue }
      if (sentKeys.has(`${num}:${variante}`)) { saltados++; continue }
      tareas.push({ epNum: num, variante, url: ep.url, tituloEp: ep.title || null })
    }
  }
  return { totalEpisodios: ordenados.length, tareas, saltados, sinIdioma }
}

// ─── Captions estilo CID ──────────────────────────────────────────────────────
export function buildPortadaCaption({ titulo, temporada, totalEpisodios, variantesDisponibles, variantesAusentes = [], archivos }) {
  const idiomas = variantesDisponibles.map((v) => VARIANTES[v].etiqueta).join(' · ')
  const fuentes = [...new Set(variantesDisponibles.map((v) => VARIANTES[v].fuente))].join(' · ')
  return [
    `> ❀ título » ${titulo}`,
    `> ✰ temporada » T${temporada}`,
    `> ❍ capítulos » ${totalEpisodios}`,
    `> ⊞ idiomas » ${idiomas} (separados)`,
    archivos != null ? `> ❖ archivos » ${archivos}` : null,
    variantesAusentes.length
      ? `> ❍ sin idioma » ${variantesAusentes.join(' · ')}`
      : null,
    `> ❒ fuente » ${fuentes}`,
  ].filter(Boolean).join('\n')
}

export function buildDocCaption({ titulo, temporada, epNum, variante }) {
  const v = VARIANTES[variante]
  return [
    `> ❀ ${titulo}`,
    `> ✰ capítulo » ${zeroPad(epNum)} · T${temporada}`,
    `> ❍ audio » ${v.audio}`,
    variante === 'sub' || variante === 'mono' ? '> ⊞ subs » Español' : null,
    `> ❒ fuente » ${v.fuente}`,
  ].filter(Boolean).join('\n')
}

// ─── Registro de enviados ─────────────────────────────────────────────────────
function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (_) { return fallback }
}

function saveJson(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(data))
    fs.renameSync(tmp, file)
  } catch (_) {}
}

const loadSent = () => loadJson(SENT_FILE, {})

function sentKeysDe(chatId, serieClave, temporada) {
  return new Set(loadSent()[`${chatId}|${serieClave}|T${temporada}`] || [])
}

function registrarSent(chatId, serieClave, temporada, clave) {
  const sent = loadSent()
  const key = `${chatId}|${serieClave}|T${temporada}`
  sent[key] = sent[key] || []
  if (!sent[key].includes(clave)) sent[key].push(clave)
  saveJson(SENT_FILE, sent)
}

// ─── Central/receptores de shuu (mismo estado que shuu-notify) ────────────────
function recipientChatIdsShuu() {
  return Object.keys(loadJson(SHUU_STATE_FILE, {})).filter((id) => id.endsWith('@g.us'))
}

// ─── Envío con reintento y reenvío (patrón shuu-notify) ───────────────────────
const ES_ERROR_CONEXION = /connection closed|stream errored|timed out|econnreset|econnrefused|socket hang up|precondition required|connection lost|websocket.*closed|not connected/i
const REINTENTO_ESPERAS_MS = [0, 10_000, 30_000, 60_000]

function socketVivo() {
  const sirve = (c) => c && typeof c.sendMessage === 'function'
  if (sirve(global.conn)) return global.conn
  if (sirve(global.shuuConn)) return global.shuuConn
  if (sirve(global.nidlAllConn)) return global.nidlAllConn
  return null
}

async function enviarConReintento(chatId, contenido, opts) {
  let ultimoError = null
  for (let i = 0; i < REINTENTO_ESPERAS_MS.length; i++) {
    if (i > 0) await sleep(REINTENTO_ESPERAS_MS[i])
    const live = socketVivo()
    if (!live) { ultimoError = new Error('Connection Closed'); continue }
    try {
      return await live.sendMessage(chatId, contenido, opts)
    } catch (e) {
      ultimoError = e instanceof Error ? e : new Error(String(e))
      if (!ES_ERROR_CONEXION.test(ultimoError.message)) throw ultimoError
    }
  }
  throw ultimoError || new Error('Connection Closed')
}

async function reenviarConReintento(chatId, mensajeCentral) {
  if (!mensajeCentral) throw new Error('No hay mensaje central para reenviar')
  let ultimoError = null
  for (let i = 0; i < REINTENTO_ESPERAS_MS.length; i++) {
    if (i > 0) await sleep(REINTENTO_ESPERAS_MS[i])
    const live = socketVivo()
    if (!live) { ultimoError = new Error('Connection Closed'); continue }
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

// Cede el turno a los estrenos de shuu-notify entre archivo y archivo:
// si su cola tiene episodios nuevos, se disparan y se espera a que
// terminen antes de seguir con la temporada.
async function esperarTurnoEstrenos(job) {
  while (!job.cancelado && (global.shuuQueueRunning || global.shuuEpisodeQueue.length)) {
    if (!global.shuuQueueRunning && global.shuuEpisodeQueue.length
      && typeof global.shuuProcesarCola === 'function') {
      global.shuuProcesarCola().catch((err) => console.error(`[nidl-all] Error en cola shuu: ${err.message}`))
    }
    await sleep(5000)
  }
}

// ─── Búsqueda de la serie por idioma ──────────────────────────────────────────
// SUB en VerAnimes (agrupa temporadas por baseSeries, como /nidl);
// doblaje en LatAnime filtrando idioma y emparejando la obra por
// seriesKey (como ensureDubSeasons de /nidl).
function episodiosMap(anime) {
  const map = new Map()
  for (const ep of Array.isArray(anime?.episodes) ? anime.episodes : []) {
    const num = Number(ep?.number ?? ep?.episode)
    if (Number.isFinite(num) && num > 0 && ep?.url && !map.has(num)) map.set(num, ep)
  }
  return map
}

async function cargarSerie(item, lib) {
  const response = await lib.getAnimeInfo(item.url)
  if (!response?.data) throw new Error(`No pude cargar ${item.title || 'la serie'}.`)
  return response.data
}

function elegirTemporada(items, seasonWanted) {
  const numeros = [...new Set(items.map((item) => seasonNumber(item)))].sort((a, b) => a - b)
  const temporada = seasonWanted ?? (numeros.includes(1) ? 1 : numeros[0])
  return { temporada, item: items.find((item) => seasonNumber(item) === temporada) || null, disponibles: numeros }
}

async function buscarSub(query, seasonWanted) {
  const result = await veranimes.searchAnime(query)
  // VerAnimes también lista entradas Latino/Castellano de la misma
  // obra: no son SUB y no deben colarse como subtitulado.
  const results = (result?.data?.results || [])
    .filter((item) => item?.title && item?.url && !languageFromText(item.title, item.slug))
  if (!results.length) return null
  const base = baseSeries(results[0].title, results[0].slug)
  let group = results.filter((item) => baseSeries(item.title, item.slug) === base)
  if (!group.length) group = [results[0]]
  group = [...new Map(group.map((item) => [item.url, item])).values()]
  const { temporada, item, disponibles } = elegirTemporada(group, seasonWanted)
  if (!item) return { sinTemporada: true, temporada: seasonWanted, disponibles, titulo: clean(results[0].title) }
  const anime = await cargarSerie(item, veranimes)
  return { temporada, item, anime, episodios: episodiosMap(anime) }
}

// SUB en MonosChinos: temporadas como entradas separadas con el
// título «<obra> S2/S3» y slug -sub-espanol. Se agrupa por claveObra
// (quita s2/s3 y sub/espanol) prefiriendo la entrada cuyo título es
// exacto a la búsqueda, para que una película homónima listada
// primero (Cowboy Bebop: Tengoku no Tobira) no se lleve la serie.
async function buscarMono(query, seasonWanted) {
  const result = await monoschinos.searchAnime(query)
  const results = (result?.data?.results || [])
    .filter((item) => item?.title && item?.url
      && String(item.language || 'sub').toLowerCase() === 'sub'
      && !languageFromText(item.title, item.slug))
  if (!results.length) return null
  const queryNorm = normalize(query)
  const queryClave = claveObra(query)
  const mejor = results.find((item) => normalize(item.title) === queryNorm)
    || results.find((item) => claveObra(item.title, item.slug) === queryClave)
    || results[0]
  const clave = claveObra(mejor.title, mejor.slug)
  let group = results.filter((item) => claveObra(item.title, item.slug) === clave)
  if (!group.length) group = [mejor]
  group = [...new Map(group.map((item) => [item.url, item])).values()]
  const { temporada, item, disponibles } = elegirTemporada(group, seasonWanted)
  if (!item) return { sinTemporada: true, temporada: seasonWanted, disponibles, titulo: clean(mejor.title) }
  const anime = await cargarSerie(item, monoschinos)
  return { temporada, item, anime, episodios: episodiosMap(anime) }
}

async function buscarDub(variante, query, temporada, clavesReferencia) {
  const lang = VARIANTES[variante].dubLang
  const result = await latanime.searchAnime(query)
  const results = (result?.data?.results || []).filter((item) => item?.title && item?.url)
  const enIdioma = results.filter((item) => {
    const itemLang = String(item.language || languageFromText(item.title, item.slug) || '').toLowerCase()
    return itemLang === lang
  })
  if (!enIdioma.length) return null
  let group = clavesReferencia?.size
    ? enIdioma.filter((item) => clavesReferencia.has(claveObra(item.title, item.slug)))
    : []
  if (!group.length && !clavesReferencia?.size) {
    // Sin referencia SUB (solo lat/cast): la obra es la del primer
    // resultado en ese idioma, agrupando sus temporadas por seriesKey.
    const clave = claveObra(enIdioma[0].title, enIdioma[0].slug)
    group = enIdioma.filter((item) => claveObra(item.title, item.slug) === clave)
  }
  if (!group.length) return null
  group = [...new Map(group.map((item) => [item.url, item])).values()]
  const { item, disponibles } = elegirTemporada(group, temporada)
  if (!item) return { sinTemporada: true, temporada, disponibles, titulo: clean(group[0].title) }
  const anime = await cargarSerie(item, latanime)
  return { temporada, item, anime, episodios: episodiosMap(anime) }
}

// Clave de obra para emparejar entre proveedores: seriesKey de /nidl
// no quita el token «s2» de LatAnime («Solo Leveling S2 Latino» →
// «solo leveling s2») y la T2 nunca emparejaba con la referencia.
function claveObra(title, slug = '') {
  return seriesKey(title, slug)
    .replace(/\b(?:s|season|temporada)\s*\d+\b/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function tituloLimpio(titulo) {
  return clean(String(titulo || 'Anime')
    .replace(/\s*\((?:latino|castellano)\)\s*$/i, '')
    .replace(/\s+(?:latino|castellano)\s*$/i, ''))
}

// ─── Descarga + envío de un archivo ───────────────────────────────────────────
async function enviarTarea(chatId, tarea, job) {
  const v = VARIANTES[tarea.variante]
  let file = null
  // Marca compartida con shuu-notify: mientras se descarga/envía, el
  // notificador de estrenos no arranca en paralelo (procesarCola la
  // respeta); entre archivos se suelta y se cede el turno.
  global.shuuAllSending = true
  try {
    file = await nidlDownloader.downloadEpisodeFile(tarea.url, {
      title: `${job.titulo}-T${job.temporada}-${v.sufijoArchivo}`,
      episode: tarea.epNum,
      variant: v.downloadVariant,
      serverPriority: v.serverPriority || null,
      quality: null,
      apiKeys: PROVIDER_API_KEYS,
      onStatus: (text) => terminalLog('estado', { mensaje: text }),
    })
    const caption = buildDocCaption({
      titulo: job.titulo, temporada: job.temporada, epNum: tarea.epNum, variante: tarea.variante,
    })
    const payload = {
      document: { url: file.filePath },
      mimetype: file.mimetype,
      fileName: file.fileName,
      caption,
      jpegThumbnail: await jpegThumbnailLibrary.createJpegThumbnail(file.filePath),
    }
    const sent = await enviarConReintento(chatId, payload)
    terminalLog('archivo enviado', { archivo: file.fileName, variante: tarea.variante, chat: chatId })
    return sent
  } finally {
    global.shuuAllSending = false
    if (file?.filePath) await nidlDownloader.cleanupDownloadFile(file.filePath)
  }
}

async function procesarNidlAll(job) {
  const claveDe = (tarea) => `${tarea.epNum}:${tarea.variante}`
  try {
    // ── Fase 1: chat invocante (central si hay reparto) ──────────
    job.fase = 'central'
    job.grupoActual = job.chat
    const tareasCentral = job.planesPorChat[job.chat].tareas
    for (let i = 0; i < tareasCentral.length; i++) {
      const tarea = tareasCentral[i]
      if (job.cancelado) break
      await esperarTurnoEstrenos(job)
      if (job.cancelado) break
      job.actual = tarea
      try {
        const msg = await enviarTarea(job.chat, tarea, job)
        job.centralDocs.set(claveDe(tarea), { tarea, msg })
        registrarSent(job.chat, job.serieClave, job.temporada, claveDe(tarea))
        job.enviados++
      } catch (err) {
        job.fallos.push(claveDe(tarea))
        job.fallosCentralKeys.add(claveDe(tarea))
        console.error(`[nidl-all] ${job.titulo} ${claveDe(tarea)} falló: ${err.message}`)
        await enviarConReintento(job.chat, {
          text: `> ❌ Capítulo *${zeroPad(tarea.epNum)}* (${VARIANTES[tarea.variante].etiqueta}) falló: ${clean(err.message, 180)}\n> Sigo con el siguiente.`,
        }).catch(() => {})
      }
      if (!job.cancelado && (i < tareasCentral.length - 1 || job.receptores.length)) await sleep(DELAY_MS)
    }

    // ── Fase 2: reenvío a receptores ─────────────────────────────
    if (!job.cancelado && job.receptores.length) {
      job.fase = 'reenvío'
      for (const chatId of job.receptores) {
        if (job.cancelado) break
        const planGrupo = job.planesPorChat[chatId]
        const pendientes = planGrupo.tareas.filter((t) => !job.fallosCentralKeys.has(claveDe(t)))
        if (!pendientes.length) continue
        job.grupoActual = chatId
        job.actual = null
        await esperarTurnoEstrenos(job)
        if (job.cancelado) break
        const aviso = buildPortadaCaption({
          titulo: job.titulo,
          temporada: job.temporada,
          totalEpisodios: planGrupo.totalEpisodios,
          variantesDisponibles: job.variantesDisponibles,
          variantesAusentes: job.ausentesDetalle,
          archivos: pendientes.length,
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
          console.warn(`[nidl-all] Portada a ${chatId} falló: ${err.message}`)
        } finally {
          global.shuuAllSending = false
        }
        for (let i = 0; i < pendientes.length; i++) {
          const tarea = pendientes[i]
          if (job.cancelado) break
          await esperarTurnoEstrenos(job)
          if (job.cancelado) break
          job.actual = tarea
          try {
            const doc = job.centralDocs.get(claveDe(tarea))
            if (doc?.msg) {
              try {
                await reenviarConReintento(chatId, doc.msg)
              } catch (err) {
                if (ES_ERROR_CONEXION.test(err.message)) throw err
                console.warn(`[nidl-all] Reenvío a ${chatId} no disponible; envío directo: ${err.message}`)
                await enviarTarea(chatId, tarea, job)
              }
            } else {
              // El central ya lo tenía de una corrida anterior y no
              // hay referencia que reenviar: envío directo a este grupo.
              await enviarTarea(chatId, tarea, job)
            }
            registrarSent(chatId, job.serieClave, job.temporada, claveDe(tarea))
            job.reenviados++
          } catch (err) {
            job.fallosReenvio.push(claveDe(tarea))
            console.error(`[nidl-all] Reenvío ${job.titulo} ${claveDe(tarea)} a ${chatId} falló: ${err.message}`)
            await enviarConReintento(job.chat, {
              text: `> ❌ Reenvío del capítulo *${zeroPad(tarea.epNum)}* (${VARIANTES[tarea.variante].etiqueta}) a un grupo falló: ${clean(err.message, 180)}\n> Sigo con el siguiente.`,
            }).catch(() => {})
          }
          if (!job.cancelado && i < pendientes.length - 1) await sleep(DELAY_MS)
        }
      }
    }
  } finally {
    global.shuuAllSending = false
    global.nidlAllJobs.delete(job.chat)
  }

  const sinIdiomaTxt = [
    ...job.ausentesDetalle,
    ...job.sinIdioma.slice(0, 20).map((c) => {
      const [ep, variante] = c.split(':')
      return `${zeroPad(ep)} ${VARIANTES[variante]?.etiqueta || variante}`
    }),
    ...(job.sinIdioma.length > 20 ? [`…y ${job.sinIdioma.length - 20} más`] : []),
  ]
  const parteReenvio = job.receptores.length
    ? `, reenviados *${job.reenviados}* a *${job.receptores.length}* grupo${job.receptores.length === 1 ? '' : 's'}${job.fallosReenvio.length ? `, fallaron reenvíos: ${job.fallosReenvio.join(', ')}` : ''}`
    : ''
  const resumen = job.cancelado
    ? `> 🛑 Cola cancelada. Enviados *${job.enviados}*, saltados *${job.saltados}*${parteReenvio}.`
    : `> ✅ Listo: *${job.titulo}* T${job.temporada} — enviados *${job.enviados}*, saltados *${job.saltados}*${parteReenvio}${sinIdiomaTxt.length ? `, sin idioma: ${sinIdiomaTxt.join(', ')}` : ''}${job.fallos.length ? `, fallaron: ${job.fallos.join(', ')}` : ''}.`
  await enviarConReintento(job.chat, { text: resumen }).catch(() => {})
}

// ─── Handler ──────────────────────────────────────────────────────────────────
const handler = async (m, { conn, text = '', usedPrefix = '/', command = '' }) => {
  if (conn) global.nidlAllConn = conn
  const esLat = /^lat-all$/i.test(command)
  const esMono = /^mono-all$/i.test(command)
  const nombreComando = esMono ? 'mono-all' : esLat ? 'lat-all' : 'ver-all'
  const parsed = parseNidlAllArgs(text, esMono ? ['mono'] : esLat ? ['lat'] : ['sub'])

  if (parsed.accion === 'stop') {
    const job = global.nidlAllJobs.get(m.chat)
    if (!job) return m.reply('> ℹ️ No hay cola de ver-all/lat-all/mono-all en este chat.')
    job.cancelado = true
    return m.reply('> 🛑 Cancelando… termina el archivo en curso y para.')
  }
  if (parsed.accion === 'status') {
    const job = global.nidlAllJobs.get(m.chat)
    if (!job) return m.reply('> ℹ️ No hay cola de ver-all/lat-all/mono-all en este chat.')
    const fase = job.fase === 'reenvío'
      ? `reenvío a grupo *${job.receptores.indexOf(job.grupoActual) + 1}/${job.receptores.length}*, reenviados *${job.reenviados}/${job.totalReenvio}*`
      : `central, enviados *${job.enviados}/${job.planesPorChat[job.chat].tareas.length}*`
    const actual = job.actual ? `${zeroPad(job.actual.epNum)} ${VARIANTES[job.actual.variante].etiqueta}` : '—'
    return m.reply(`> 📡 *${job.titulo}* T${job.temporada}: fase ${fase}, va por el capítulo *${actual}*, saltados *${job.saltados}*${job.fallos.length ? `, fallaron: ${job.fallos.join(', ')}` : ''}${job.fallosReenvio.length ? `, fallaron reenvíos: ${job.fallosReenvio.join(', ')}` : ''}.`)
  }
  if (!parsed.query) {
    return m.reply(`> Uso: *${usedPrefix}ver-all <anime> [T2]* (SUB VerAnimes) · *${usedPrefix}lat-all <anime> [T2]* (Latino) · *${usedPrefix}mono-all <anime> [T2]* (SUB MonosChinos)\n> Ejemplo: *${usedPrefix}mono-all Oshi no Ko T2*`)
  }
  if (global.nidlAllJobs.has(m.chat)) {
    return m.reply(`> ⏳ Ya hay una cola en este chat. Cancela con *${usedPrefix}${nombreComando} stop*`)
  }
  if (global.nidlAllJobs.size) {
    return m.reply('> ⏳ Ya hay una cola de ver-all/lat-all/mono-all corriendo en otro chat; espera a que termine.')
  }

  const { query, season: seasonWanted, variantes } = parsed
  terminalLog('comando recibido', { query: clean(query), temporada: seasonWanted || 'auto', variantes })

  // Búsqueda por idioma: SUB primero (referencia de obra/temporada),
  // luego el doblaje emparejado por seriesKey.
  const series = {}
  const errores = {}
  let temporada = seasonWanted
  let tituloRef = null
  try {
    if (variantes.includes('sub')) {
      series.sub = await buscarSub(query, seasonWanted).catch((err) => { errores.sub = err; return null })
      if (series.sub && !series.sub.sinTemporada) {
        temporada = series.sub.temporada
        tituloRef = series.sub.anime?.title || series.sub.item?.title
      }
    }
    if (variantes.includes('mono')) {
      series.mono = await buscarMono(query, seasonWanted).catch((err) => { errores.mono = err; return null })
      if (series.mono && !series.mono.sinTemporada && !tituloRef) {
        temporada = series.mono.temporada
        tituloRef = series.mono.anime?.title || series.mono.item?.title
      }
    }
    for (const variante of variantes.filter((v) => v !== 'sub' && v !== 'mono')) {
      const claves = new Set([
        claveObra(tituloRef || ''), claveObra(query),
        claveObra(series.sub?.item?.title || '', series.sub?.item?.slug || ''),
        claveObra(series.mono?.item?.title || '', series.mono?.item?.slug || ''),
      ].filter(Boolean))
      series[variante] = await buscarDub(variante, query, temporada ?? 1, variantes.includes('sub') || variantes.includes('mono') ? claves : null)
        .catch((err) => { errores[variante] = err; return null })
      if (series[variante] && !series[variante].sinTemporada && !tituloRef) {
        temporada = series[variante].temporada
        tituloRef = series[variante].anime?.title || series[variante].item?.title
      }
    }
  } catch (err) {
    console.error('[nidl-all]', err?.stack || err)
    return m.reply(`> ❌ Error al buscar: ${clean(err.message, 250)}`)
  }

  const disponibles = variantes.filter((v) => series[v] && !series[v].sinTemporada && series[v].episodios.size)
  const ausentes = variantes.filter((v) => !disponibles.includes(v))
  if (!disponibles.length) {
    const sinTemporada = variantes.map((v) => series[v]).find((s) => s?.sinTemporada)
    if (sinTemporada) {
      return m.reply(`> ❌ *${tituloLimpio(sinTemporada.titulo)}* no tiene T${seasonWanted} en ${variantes.map((v) => VARIANTES[v].fuente).join('/')}. Disponibles: ${sinTemporada.disponibles.map((n) => `T${n}`).join(', ')}.`)
    }
    const detalle = variantes.map((v) => errores[v] ? `${VARIANTES[v].fuente}: ${clean(errores[v].message, 120)}` : null).filter(Boolean).join(' · ')
    return m.reply(`> ❌ No encontré *${clean(query)}* en ${variantes.map((v) => VARIANTES[v].fuente).join(' ni ')}.${detalle ? `\n> ${detalle}` : ''}`)
  }
  temporada = temporada ?? series[disponibles[0]].temporada
  const titulo = tituloLimpio(tituloRef || query)
  const serieClave = claveObra(titulo) || normalize(query)
  const episodiosPorVariante = Object.fromEntries(
    variantes.map((v) => [v, disponibles.includes(v) ? series[v].episodios : null]),
  )
  terminalLog('serie resuelta', {
    titulo, temporada,
    episodios: Object.fromEntries(disponibles.map((v) => [v, series[v].episodios.size])),
    ausentes,
  })

  // Reparto solo desde el central de shuu; fuera, solo este chat.
  const recipientsShuu = recipientChatIdsShuu()
  const esCentral = recipientsShuu.length > 0 && m.chat === recipientsShuu[0]
  const recipients = esCentral ? recipientsShuu : [m.chat]
  const receptores = recipients.slice(1)
  const planesPorChat = Object.fromEntries(recipients.map((chatId) => [
    chatId,
    planNidlAll(episodiosPorVariante, variantes, sentKeysDe(chatId, serieClave, temporada)),
  ]))
  const plan = planesPorChat[m.chat]
  const totalReenvio = receptores.reduce((n, chatId) => n + planesPorChat[chatId].tareas.length, 0)
  if (!plan.tareas.length && !totalReenvio) {
    return m.reply(`> ℹ️ *${titulo}* T${temporada}: nada que enviar (${plan.totalEpisodios} capítulos, ${plan.saltados} archivos ya enviados${ausentes.length ? `, sin ${ausentes.map((v) => VARIANTES[v].etiqueta).join('/')}` : ''}).`)
  }

  const job = {
    chat: m.chat, titulo, temporada, serieClave,
    variantes, variantesDisponibles: disponibles, variantesAusentes: ausentes,
    ausentesDetalle: ausentes.map((v) => series[v]?.sinTemporada
      ? `${VARIANTES[v].etiqueta} T${temporada} no encontrada`
      : `${VARIANTES[v].etiqueta} no encontrado`),
    planesPorChat, receptores, totalReenvio,
    sinIdioma: plan.sinIdioma, saltados: plan.saltados,
    enviados: 0, reenviados: 0, fallos: [], fallosReenvio: [],
    fallosCentralKeys: new Set(), centralDocs: new Map(),
    fase: 'central', grupoActual: m.chat, actual: null, cancelado: false,
    cover: series[disponibles[0]].anime?.image || series[disponibles[0]].item?.image || null,
  }
  global.nidlAllJobs.set(m.chat, job)

  const aviso = buildPortadaCaption({
    titulo, temporada, totalEpisodios: plan.totalEpisodios,
    variantesDisponibles: disponibles, variantesAusentes: job.ausentesDetalle,
    archivos: plan.tareas.length,
  })
  if (job.cover) {
    await conn.sendMessage(m.chat, { image: { url: job.cover }, caption: aviso }, { quoted: m })
      .catch(() => m.reply(aviso))
  } else {
    await m.reply(aviso)
  }
  procesarNidlAll(job).catch((err) => console.error(`[nidl-all] Error: ${err.message}`))
  return undefined
}

// Ganchos de prueba (no usados por el bot).
export { buscarSub as _buscarSub, buscarMono as _buscarMono, buscarDub as _buscarDub, claveObra as _claveObra }

handler.help = ['ver-all <anime> [T2]', 'lat-all <anime> [T2]', 'mono-all <anime> [T2]', 'ver-all stop|status', 'lat-all stop|status', 'mono-all stop|status']
handler.tags = ['anime', 'downloader']
handler.command = /^(?:ver-all|lat-all|mono-all)$/i

export default handler
