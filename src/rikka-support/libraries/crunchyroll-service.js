import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'

// Neutral data/cache location, intentionally separate from notifier state.
// Directories/files are created only when credentials or title metadata are used.
const CACHE_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../../tmp/crunchyroll-service')
const CACHE_PATH = join(CACHE_DIR, 'public-credentials.json')
const TITLE_CACHE_PATH = join(CACHE_DIR, 'anime-title-cache.json')
const CR_BETA = 'https://beta-api.crunchyroll.com'
const CR_BASE = 'https://www.crunchyroll.com'
const CREDENTIAL_SOURCES = [
  ['crunchyroll-rs', 'https://raw.githubusercontent.com/crunchy-labs/artifacts/main/credentials.json'],
  ['crextractor-tv', 'https://raw.githubusercontent.com/vitalygashkov/crextractor/refs/heads/main/credentials.tv.json'],
  ['crextractor-mobile', 'https://raw.githubusercontent.com/vitalygashkov/crextractor/refs/heads/main/credentials.mobile.json'],
]
const FALLBACK_ID = 'szrlf8xrlwge22mym1zg'
const FALLBACK_SECRET = 'G0IDpzhSwICbTYDiS2dGMwicTw8eUMI0'
const FALLBACK_BASIC = 'Basic c3pybGY4eHJsd2dlMjJteW0xemc6RzBJRHB6aFN3SUNiVFlEaVMyZEdNd2ljVHc4ZVVNSTA='
const NX_BASIC = 'Basic ZXI5bmdnMmtvNW9oaXJsYTUxaTI6VmwxVDBQbjhRWko2d3o0NnhYRGxIekRGUDV0Wlgxb3E='
const NX_UA = 'Crunchyroll/ANDROIDTV/3.76.0_22366 (Android 12; en-US; SHIELD Android TV Build/SR1A.220624.014)'
const WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'
const DEVICE_ID = randomUUID()
const ANON_ID = randomUUID()
const TTL = 6 * 60 * 60_000
const RETRY_MS = 15 * 60_000
let credentials = { id: FALLBACK_ID, secret: FALLBACK_SECRET, basic: FALLBACK_BASIC, ua: 'Crunchyroll/ANDROIDTV/3.81.0_22375 (Android 16; en-US; sdk_gphone64_x86_64)' }
let credentialsExpiry = 0
let credentialsJob = null
let accessToken = null
let tokenExpiry = 0
let impitJob = null
let impitUnavailable = false

async function request(url, options = {}) {
  const opts = { ...options, signal: options.signal || AbortSignal.timeout(12_000) }
  if (!impitUnavailable) {
    if (!impitJob) impitJob = import('impit').then(({ Impit }) => new Impit({ browser: 'chrome' })).catch(() => { impitUnavailable = true; return null })
    const client = await impitJob
    if (client) {
      try { return await client.fetch(String(url), opts) } catch { /* native fetch fallback */ }
    }
  }
  return fetch(url, opts)
}

function parseVersion(value, code) {
  const match = String(value || '').trim().match(/^((?:\d+\.){1,3}\d+)(?:\s*\((\d{2,10})\)|[_-](\d{2,10}))?$/)
  const build = match?.[2] || match?.[3] || (String(code || '').match(/^\d{2,10}$/)?.[0])
  return match && build ? { version: match[1], build } : null
}
function parseCredentials(payload) {
  const profile = payload?.android_tv ? [payload.android_tv, 'ANDROIDTV'] : payload?.android_phone ? [payload.android_phone, 'ANDROID'] : [payload, payload?.platform === 'ANDROID' ? 'ANDROID' : 'ANDROIDTV']
  const [data, platform] = profile
  const version = parseVersion(data?.version, data?.version_code || data?.build)
  if (!version) throw new Error('versión de cliente ausente/inválida')
  let id = data.client_id || data.id || '', secret = data.client_secret || data.secret || ''
  const encoded = data.basic_auth_token || data.authorization || (data.encoded ? `Basic ${data.encoded}` : '')
  let basic = typeof encoded === 'string' ? encoded.trim() : ''
  if (basic && !basic.startsWith('Basic ')) basic = `Basic ${basic}`
  if (!/^Basic [A-Za-z0-9+/]+=*$/.test(basic)) basic = ''
  if ((!id || !secret) && basic) {
    try { const pair = Buffer.from(basic.slice(6), 'base64').toString(); const i = pair.indexOf(':'); if (i > 0) { id ||= pair.slice(0, i); secret ||= pair.slice(i + 1) } } catch {}
  }
  if (!basic && id && secret) basic = `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`
  if (!basic) throw new Error('credencial Basic inválida')
  return { id, secret, basic, version: version.version, build: version.build, ua: `Crunchyroll/${platform}/${version.version}_${version.build} (Android 16; en-US; sdk_gphone64_x86_64)`, platform }
}
function storeRemoteCredentials(c, source) {
  try {
    mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 })
    chmodSync(CACHE_DIR, 0o700)
    const tmp = `${CACHE_PATH}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify({ version: `${c.version} (${c.build})`, client_id: c.id, client_secret: c.secret, authorization: c.basic, platform: c.platform, source, savedAt: Date.now() }), { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, CACHE_PATH)
  } catch { /* cache is optional */ }
}
async function refreshCredentials(force = false) {
  if (credentialsJob) return credentialsJob
  if (!force && Date.now() < credentialsExpiry) return
  credentialsJob = (async () => {
    const errors = []
    for (const [name, url] of CREDENTIAL_SOURCES) {
      try {
        const res = await request(url, { headers: { Accept: 'application/json', 'User-Agent': WEB_UA }, signal: AbortSignal.timeout(8_000) })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const text = await res.text()
        if (text.length > 64 * 1024) throw new Error('respuesta mayor a 64 KiB')
        credentials = parseCredentials(JSON.parse(text))
        storeRemoteCredentials(credentials, name)
        credentialsExpiry = Date.now() + TTL
        return
      } catch (err) { errors.push(`${name}: ${err.message}`) }
    }
    try {
      if (existsSync(CACHE_PATH)) {
        const cached = parseCredentials(JSON.parse(readFileSync(CACHE_PATH, 'utf8')))
        credentials = cached
        credentialsExpiry = Date.now() + RETRY_MS
        return
      }
    } catch (err) { errors.push(`cache local: ${err.message}`) }
    credentialsExpiry = Date.now() + RETRY_MS
    if (!credentials.basic) throw new Error(`No hay credenciales Crunchyroll válidas (${errors.join('; ')})`)
  })().finally(() => { credentialsJob = null })
  return credentialsJob
}
async function postToken(params, authorization, userAgent = credentials.ua) {
  let lastError
  for (const endpoint of [`${CR_BETA}/auth/v1/token`, `${CR_BASE}/auth/v1/token`]) {
    try {
      const res = await request(endpoint, { method: 'POST', headers: { Authorization: authorization, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'User-Agent': userAgent, 'ETP-Anonymous-ID': ANON_ID }, body: new URLSearchParams(params).toString(), signal: AbortSignal.timeout(12_000) })
      if (res.ok || ([400, 401].includes(res.status) && String(res.headers.get('content-type')).includes('json'))) return res
      lastError = new Error(`HTTP ${res.status} en OAuth`)
    } catch (err) { lastError = err }
  }
  throw lastError || new Error('No se pudo contactar OAuth Crunchyroll')
}
async function getToken(force = false) {
  if (!force && accessToken && Date.now() < tokenExpiry - 30_000) return accessToken
  await refreshCredentials()
  const params = { grant_type: 'client_id', scope: 'offline_access', device_id: DEVICE_ID, device_name: 'emu64xa', device_type: 'ANDROIDTV', client_id: credentials.id, client_secret: credentials.secret }
  let res = await postToken(params, credentials.basic)
  if (!res.ok && [400, 401, 403].includes(res.status)) {
    res = await postToken({ grant_type: 'client_id', scope: 'offline_access', device_id: DEVICE_ID, device_name: 'emu64xa', device_type: 'ANDROIDTV' }, NX_BASIC, NX_UA)
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    if (/client_inactive|invalid_client/i.test(body)) {
      credentialsExpiry = 0
      await refreshCredentials(true)
      res = await postToken(params, credentials.basic)
    }
  }
  if (!res.ok) throw new Error(`OAuth anónimo Crunchyroll HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 160)}`)
  const data = await res.json()
  if (!data.access_token) throw new Error('OAuth Crunchyroll no devolvió access_token')
  accessToken = data.access_token
  tokenExpiry = Date.now() + (Number(data.expires_in) || 3600) * 1000
  return accessToken
}
function normalizeLocale(value) {
  const raw = String(value || '').trim().replace(/_/g, '-')
  if (!raw) return ''
  const key = raw.toLowerCase()
  const aliases = { 'es-la': 'es-419', 'es-mx': 'es-419', es419: 'es-419', jajp: 'ja-JP', 'ja-jp': 'ja-JP', eses: 'es-ES', 'es-es': 'es-ES', en: 'en-US', 'en-us': 'en-US' }
  if (aliases[key]) return aliases[key]
  const [language, region] = raw.split('-')
  return region ? `${language.toLowerCase()}-${region.length === 2 ? region.toUpperCase() : region}` : language.toLowerCase()
}
function extractImage(images = {}) {
  const items = Object.values(images || {}).flat(Infinity).filter(Boolean).map(item => typeof item === 'string' ? { source: item, width: 0, height: 0 } : typeof item === 'object' ? { source: item.source || item.url || '', width: Number(item.width) || 0, height: Number(item.height) || 0 } : null).filter(x => x?.source)
  return items.sort((a, b) => (b.width * b.height || b.width) - (a.width * a.height || a.width))[0]?.source || ''
}
function extractVersions(item, meta) {
  const versions = [...(Array.isArray(item.versions) ? item.versions : []), ...(Array.isArray(meta.versions) ? meta.versions : [])]
  const map = new Map()
  for (const v of versions) {
    const guid = String(v?.guid || v?.id || '').trim(), audioLocale = normalizeLocale(v?.audio_locale || v?.audioLocale || v?.audio_language)
    if (guid && audioLocale && !map.has(guid)) map.set(guid, { guid, audioLocale, original: Boolean(v.original) })
  }
  return [...map.values()]
}
function normalizeEpisode(p) {
  const meta = p.episode_metadata || {}, id = p.id || '', slug = p.slug_title || meta.slug_title || ''
  const seasonTitle = p.season_title || meta.season_title || ''
  let series = p.series_title || meta.series_title || ''
  if (seasonTitle && series && !series.includes(seasonTitle) && !seasonTitle.startsWith(series)) series += ` ${seasonTitle}`
  if (!series.trim()) series = p.title || 'Anime Desconocido'
  let audioLocale = normalizeLocale(p.audio_locale || meta.audio_locale || meta.audio_locales?.[0] || '')
  if (!audioLocale && /ES419$/i.test(id)) audioLocale = 'es-419'
  const air = p.premium_available_date || p.availability_starts || p.episode_air_date || ''
  const seasonRaw = p.season_number ?? meta.season_number
  const seasonNumber = seasonRaw == null || seasonRaw === '' ? null : Number(seasonRaw)
  return {
    id, series: series.trim(), seriesTitleEn: '', seriesId: p.series_id || meta.series_id || '', seasonId: p.season_id || meta.season_id || '',
    seasonNumber: Number.isFinite(seasonNumber) ? seasonNumber : null, seasonTitle: seasonTitle || '', description: String(p.description || meta.description || '').trim(),
    subLocales: [...new Set([...(p.subtitle_locales || []), ...(meta.subtitle_locales || [])].map(normalizeLocale).filter(Boolean))],
    epTitle: p.title || '', epNum: p.episode_number ?? meta.episode_number ?? 'Especial',
    link: `https://www.crunchyroll.com/watch/${id}${slug ? `/${slug}` : ''}`, audioLocale,
    image: extractImage(p.images), airTime: air ? (Number.isFinite(Date.parse(air)) ? Date.parse(air) : 0) : 0, versions: extractVersions(p, meta),
  }
}
let titleCache = null
let titleQueue = Promise.resolve()
let lastTitleRequestAt = 0
let titleApiRetryAt = 0
function loadTitleCache() {
  if (titleCache) return titleCache
  try {
    const data = JSON.parse(readFileSync(TITLE_CACHE_PATH, 'utf8'))
    titleCache = data && typeof data === 'object' && !Array.isArray(data) ? data : {}
  } catch { titleCache = {} }
  return titleCache
}
function saveTitleCache() {
  try {
    mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 })
    chmodSync(CACHE_DIR, 0o700)
    const tmp = `${TITLE_CACHE_PATH}.${process.pid}-${randomUUID()}.tmp`
    writeFileSync(tmp, JSON.stringify(titleCache || {}), { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, TITLE_CACHE_PATH)
  } catch {}
}
function titleKey(text) {
  return String(text || '').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
}
function titleSimilarity(left, right) {
  const a = titleKey(left), b = titleKey(right)
  if (!a || !b) return 0
  if (a === b) return 1
  if (a.includes(b) || b.includes(a)) return 0.85
  const at = new Set(a.split(' ')), bt = new Set(b.split(' '))
  const overlap = [...at].filter(x => bt.has(x)).length
  return (2 * overlap) / (at.size + bt.size)
}
async function paceTitleRequest() {
  const previous = titleQueue
  let release
  titleQueue = new Promise(resolve => { release = resolve })
  await previous
  const wait = 400 - (Date.now() - lastTitleRequestAt)
  if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
  lastTitleRequestAt = Date.now()
  release()
}
async function lookupAniListTitle(series) {
  if (Date.now() < titleApiRetryAt) return null
  const query = String(series || '').replace(/\s*\b(?:season|temporada)\s+\d+\b.*$/i, '').trim() || String(series || '')
  const key = titleKey(query)
  const cache = loadTitleCache()
  const prior = cache[key]
  if (prior && Date.now() - prior.savedAt < 30 * 24 * 60 * 60_000) return prior
  await paceTitleRequest()
  const res = await fetch('https://graphql.anilist.co', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': WEB_UA },
    body: JSON.stringify({
      query: 'query ($search: String) { Page(perPage: 5) { media(search: $search, type: ANIME) { title { romaji english native } synonyms coverImage { large extraLarge } } } }',
      variables: { search: query },
    }),
    signal: AbortSignal.timeout(12_000),
  })
  if (!res.ok) throw new Error(`AniList HTTP ${res.status}`)
  const json = await res.json()
  const media = Array.isArray(json?.data?.Page?.media) ? json.data.Page.media : []
  let best = null, bestScore = 0
  for (const item of media) {
    const title = item?.title || {}
    const score = Math.max(0, ...[title.romaji, title.english, title.native, ...(Array.isArray(item.synonyms) ? item.synonyms : [])].map(candidate => titleSimilarity(series, candidate)))
    if (score > bestScore) { best = item; bestScore = score }
  }
  const title = best && bestScore >= 0.42 ? {
    romaji: String(best.title?.romaji || '').trim() || null,
    english: String(best.title?.english || '').trim() || null,
    coverImage: String(best.coverImage?.extraLarge || best.coverImage?.large || '').trim() || null,
  } : { romaji: null, english: null, coverImage: null }
  cache[key] = { ...title, savedAt: Date.now() }
  saveTitleCache()
  return cache[key]
}
async function enrichTitles(episodes) {
  let next = 0
  const workers = Array.from({ length: Math.min(3, episodes.length) }, async () => {
    while (next < episodes.length) {
      const ep = episodes[next++]
      try {
        const title = await lookupAniListTitle(ep.series)
        if (title?.romaji) ep.series = title.romaji
        if (title?.english && title.english !== ep.series) ep.seriesTitleEn = title.english
        if (title?.coverImage) ep.coverImage = title.coverImage
      } catch {
        titleApiRetryAt = Date.now() + 5 * 60_000
        /* Episode data remains usable without AniList. */
      }
    }
  })
  await Promise.all(workers)
}
async function fetchBrowse(locale, start, count) {
  const params = new URLSearchParams({ count: String(count), start: String(start), sort_by: 'newly_added', type: 'episode', locale })
  let lastError
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const token = await getToken(attempt > 0)
      const res = await request(`${CR_BETA}/content/v2/discover/browse?${params}`, { headers: { Authorization: `Bearer ${token}`, 'User-Agent': credentials.ua, Accept: 'application/json' }, signal: AbortSignal.timeout(18_000) })
      if (res.ok) return await res.json()
      if (res.status === 401) { accessToken = null; tokenExpiry = 0; lastError = new Error(`Crunchyroll HTTP 401; token renovado (intento ${attempt + 1})`); continue }
      if (res.status === 429 || res.status >= 500) { lastError = new Error(`Crunchyroll browse HTTP ${res.status}`); if (attempt < 2) { await new Promise(r => setTimeout(r, 500 * (attempt + 1))); continue } }
      throw new Error(`Crunchyroll browse HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 150)}`)
    } catch (err) { lastError = err; if (attempt < 2 && /timeout|fetch|network|socket/i.test(err.message)) await new Promise(r => setTimeout(r, 500 * (attempt + 1))); else if (attempt >= 2) break }
  }
  throw new Error(`No se pudieron consultar episodios de Crunchyroll: ${lastError?.message || 'error desconocido'}`)
}

/** Consulta el catálogo público de episodios, sin iniciar sesión de cuenta. */
export async function getLatestEpisodes(limit = 10) {
  const requested = Math.max(0, Math.min(500, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 10))
  if (!requested) return []
  const count = Math.min(100, Math.max(20, requested))
  let primaryError
  try {
    const [spanish, english] = await Promise.all([
      fetchBrowse('es-419', 0, count), fetchBrowse('en-US', 0, count).catch(() => null),
    ])
    const rows = [...(Array.isArray(spanish?.data) ? spanish.data : spanish?.items || [])]
    const episodes = [...new Map(rows.map(normalizeEpisode).filter(ep => ep.id && ep.series).map(ep => [ep.id, ep])).values()]
    const enRows = Array.isArray(english?.data) ? english.data : english?.items || []
    const enTitles = new Map(enRows.map(row => [row?.id, String(row?.series_title || row?.episode_metadata?.series_title || '').trim()]).filter(([id, title]) => id && title))
    for (const ep of episodes) { const title = enTitles.get(ep.id); if (title && title !== ep.series) ep.seriesTitleEn = title }
    const latest = episodes.slice(0, requested)
    await enrichTitles(latest)
    return latest
  } catch (err) { primaryError = err }
  throw new Error(`Consulta browse fallida: ${primaryError.message}`)
}
