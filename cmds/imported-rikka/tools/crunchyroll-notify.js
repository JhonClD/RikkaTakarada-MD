import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import os from 'os'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { randomUUID } from 'crypto'

const __dirname = dirname(fileURLToPath(import.meta.url))
const IS_TEST_CONTEXT = Boolean(process.env.NODE_TEST_CONTEXT)
const TMP_DIR = join(__dirname, '../../../tmp/cr-notify')
const DB_PATH = join(TMP_DIR, 'crunchyroll-seen.json')
const CFG_PATH = join(TMP_DIR, 'crunchyroll-cfg.json')
const CRED_CACHE_PATH = join(TMP_DIR, 'crunchyroll-creds-cache.json')
const LOCAL_CREDENTIALS_PATH = join(__dirname, 'credentials.tv.json')

if (!existsSync(TMP_DIR)) mkdirSync(TMP_DIR, { recursive: true })
try { chmodSync(TMP_DIR, 0o700) } catch {}
for (const sensitivePath of [DB_PATH, CFG_PATH, CRED_CACHE_PATH, LOCAL_CREDENTIALS_PATH]) {
  if (existsSync(sensitivePath)) {
    try { chmodSync(sensitivePath, 0o600) } catch {}
  }
}

const CR_BASE = 'https://www.crunchyroll.com'
const CR_BETA = 'https://beta-api.crunchyroll.com'
const CR_AUTH_ENDPOINTS = [`${CR_BETA}/auth/v1/token`, `${CR_BASE}/auth/v1/token`]

const CRUNCHYROLL_RS_ARTIFACTS = 'https://raw.githubusercontent.com/crunchy-labs/artifacts/main/credentials.json'
const CREDENTIALS_TV_URL = 'https://raw.githubusercontent.com/vitalygashkov/crextractor/refs/heads/main/credentials.tv.json'
const CREDENTIALS_MOBILE_URL = 'https://raw.githubusercontent.com/vitalygashkov/crextractor/refs/heads/main/credentials.mobile.json'

// Respaldo actualizado a Crunchyroll Android TV v3.81.0 (build 22375) + cliente Web para etp_rt.
const FALLBACK_CLIENT_ID = 'szrlf8xrlwge22mym1zg'
const FALLBACK_CLIENT_SECRET = 'G0IDpzhSwICbTYDiS2dGMwicTw8eUMI0'
const BASIC_ANON_FALLBACK = 'Basic c3pybGY4eHJsd2dlMjJteW0xemc6RzBJRHB6aFN3SUNiVFlEaVMyZEdNd2ljVHc4ZVVNSTA='
const BASIC_AUTH_FALLBACK = BASIC_ANON_FALLBACK
const WEB_BASIC_AUTH = 'Basic bm9haWhkZXZtXzZpeWcwYThsMHE6'
const CR_UA_FALLBACK = 'Crunchyroll/ANDROIDTV/3.81.0_22375 (Android 16; en-US; sdk_gphone64_x86_64)'
const NX_BASIC = 'Basic ZXI5bmdnMmtvNW9oaXJsYTUxaTI6VmwxVDBQbjhRWko2d3o0NnhYRGxIekRGUDV0Wlgxb3E='
const NX_UA = 'Crunchyroll/ANDROIDTV/3.76.0_22366 (Android 12; en-US; SHIELD Android TV Build/SR1A.220624.014)'
const CR_WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'

function envNum(name, def, min = 0) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return def
  const n = Number(raw)
  return Number.isFinite(n) && n >= min ? n : def
}

const SEND_JID_DELAY_MS = envNum('CR_SEND_JID_DELAY_MS', 0, 0)
const SEND_DELAY_MS     = envNum('CR_SEND_DELAY_MS', 0, 0)
const BROWSE_TIMEOUT_MS = envNum('CR_BROWSE_TIMEOUT_MS', 20000, 1000)
const TITLE_PACE_MS     = envNum('CR_TITLE_PACE_MS', 150, 0)
const MAL_PACE_MS       = envNum('CR_MAL_PACE_MS', 250, 0)
const DEBUG_LOCALE = process.env.CR_DEBUG_LOCALE === '1'
const BROWSE_EN_ENABLED = process.env.CR_BROWSE_EN !== '0'

const ANON_ETP_ID = randomUUID()
const DEVICE_TYPE = 'ANDROIDTV'
const DEVICE_NAME = 'emu64xa'
const MAX_SEEN = 2500
const TRACKS_PATH = join(TMP_DIR, 'crunchyroll-tracks.json')
const PENDING_PATH = join(TMP_DIR, 'crunchyroll-pending.json')
const MAX_TRACKS = 2500
const MAX_PENDING_ENTRIES = 300
const MAX_DELIVERY_ATTEMPTS = 5
const MAX_ALL_FAILED_ATTEMPTS = 24
const CREDENTIAL_CACHE_MS = 6 * 60 * 60_000
const CREDENTIAL_RETRY_MS = 15 * 60_000
const COOKIE_TTL = 6 * 60 * 60_000
const HEALTH_INTERVAL_MS = 30 * 60_000

const _stats = {
  lastCheckAt: 0, lastSuccessAt: 0, lastError: null, lastErrorAt: 0,
  consecutiveErrors: 0, consecutiveRateLimits: 0,
  lastCycleMs: 0, lastNewCount: 0, lastTrackCount: 0, lastDeepScanAt: 0,
  lastPagesFetched: 0,
}

let BASIC_ANON = BASIC_ANON_FALLBACK
let BASIC_AUTH = BASIC_AUTH_FALLBACK
let CLIENT_ID = FALLBACK_CLIENT_ID
let CLIENT_SECRET = FALLBACK_CLIENT_SECRET
let CR_UA = CR_UA_FALLBACK
let _credCache = { exp: 0, source: 'fallback', lastError: null }
let _credRefresh = null

// Circuit breaker global para evitar tormentas de 429 entre peticiones concurrentes.
let _rateLimitUntil = 0

const delay = ms => new Promise(r => setTimeout(r, ms))

// --- TLS Fetch (impit + fallback seguro) ---
let impitClientPromise = null
let impitUnavailable = false

async function getImpitClient() {
  if (impitUnavailable) return null
  if (!impitClientPromise) {
    impitClientPromise = import('impit')
      .then(({ Impit }) => new Impit({ browser: 'chrome' }))
      .catch((err) => {
        impitUnavailable = true
        impitClientPromise = null
        console.warn(`[CR-Notify] impit no disponible: ${err.message}`)
        return null
      })
  }
  return impitClientPromise
}

async function tlsFetch(url, options = {}) {
  const impit = await getImpitClient()
  if (!impit) return fetch(url, options)
  const headers = {}
  for (const [key, value] of Object.entries(options.headers || {})) {
    if (value !== undefined && value !== null && value !== '') headers[key] = value
  }
  try {
    return await impit.fetch(String(url), { ...options, headers })
  } catch (err) {
    // Si ya expiró el timeout o se abortó la señal, no reintentar con una señal muerta.
    if (options.signal?.aborted || err?.name === 'AbortError' || err?.name === 'TimeoutError') {
      throw err
    }
    console.warn(`[CR-Notify] impit falló (${err.message}); reintentando con fetch nativo...`)
    return fetch(url, { ...options, headers })
  }
}

function writeJsonAtomic(path, value) {
  const tmp = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf-8')
    try { chmodSync(tmp, 0o600) } catch {}
    renameSync(tmp, path)
  } catch (err) {
    try { unlinkSync(tmp) } catch {}
    throw err
  }
}

export function isValidBasicCredential(value) {
  if (typeof value !== 'string' || !/^Basic [A-Za-z0-9+/]+={0,2}$/.test(value) || value.length > 512) return false
  try {
    const decoded = Buffer.from(value.slice(6), 'base64').toString('utf8')
    const separator = decoded.indexOf(':')
    return separator > 0 && separator < decoded.length - 1 && !/[\u0000-\u001f\u007f]/.test(decoded)
  } catch { return false }
}

export function extractBasicClientPair(basicHeader) {
  if (!isValidBasicCredential(basicHeader)) return null
  try {
    const decoded = Buffer.from(basicHeader.slice(6), 'base64').toString('utf8')
    const separator = decoded.indexOf(':')
    if (separator <= 0 || separator >= decoded.length - 1) return null
    return {
      clientId: decoded.slice(0, separator),
      clientSecret: decoded.slice(separator + 1),
    }
  } catch {
    return null
  }
}

function parseClientVersion(value, versionCode = null) {
  if (typeof value !== 'string' || !value.trim() || value.length > 48) return null
  const trimmed = value.trim()
  const parenMatch = trimmed.match(/^((?:\d+\.){1,3}\d+)\s*\((\d{2,10})\)$/)
  if (parenMatch) return { version: parenMatch[1], build: parenMatch[2] }
  const plainMatch = trimmed.match(/^((?:\d+\.){1,3}\d+)(?:[_-](\d{2,10}))?$/)
  if (!plainMatch) return null
  const build = plainMatch[2] || (versionCode && /^\d{2,10}$/.test(String(versionCode).trim()) ? String(versionCode).trim() : null)
  return build ? { version: plainMatch[1], build } : null
}

function buildUserAgent(version, build, platform = 'ANDROIDTV') {
  return `Crunchyroll/${platform}/${version}_${build} (Android 16; en-US; sdk_gphone64_x86_64)`
}

function buildBasicAuth(clientId, clientSecret) {
  if (typeof clientId !== 'string' || typeof clientSecret !== 'string') return null
  if (!clientId || !clientSecret || clientId.length > 128 || clientSecret.length > 128) return null
  if (/[\u0000-\u001f\u007f]/.test(clientId + clientSecret)) return null
  const b64 = 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
  return isValidBasicCredential(b64) ? b64 : null
}

export function parseCrunchyrollCredentialsPayload(credentials) {
  if (!credentials || typeof credentials !== 'object') {
    throw new Error('JSON de credenciales vacío')
  }

  const profileEntry = credentials.android_tv
    ? { data: credentials.android_tv, platform: 'ANDROIDTV' }
    : credentials.android_phone
      ? { data: credentials.android_phone, platform: 'ANDROID' }
      : null

  if (profileEntry && typeof profileEntry.data === 'object') {
    const p = profileEntry.data
    const client = parseClientVersion(p.version, p.version_code || p.build)
    if (!client) throw new Error('versión inválida')
    const rawToken = typeof p.basic_auth_token === 'string' && p.basic_auth_token.trim()
      ? (p.basic_auth_token.trim().startsWith('Basic ') ? p.basic_auth_token.trim() : `Basic ${p.basic_auth_token.trim()}`)
      : null
    const fromPair = buildBasicAuth(p.client_id || p.id, p.client_secret || p.secret)
    const authorization = isValidBasicCredential(rawToken) ? rawToken : fromPair
    if (!isValidBasicCredential(authorization)) throw new Error('authorization inválida')
    const pair = extractBasicClientPair(authorization)
    return {
      authorization,
      basicAuth: fromPair || authorization,
      clientId: p.client_id || p.id || pair?.clientId || '',
      clientSecret: p.client_secret || p.secret || pair?.clientSecret || '',
      client,
      platform: profileEntry.platform,
    }
  }

  const client = parseClientVersion(credentials.version, credentials.version_code || credentials.build)
  if (!client) throw new Error('versión inválida')
  const fromEncoded = typeof credentials.encoded === 'string' && credentials.encoded.trim()
    ? `Basic ${credentials.encoded.trim()}`
    : null
  const fromPair = buildBasicAuth(credentials.client_id || credentials.id, credentials.client_secret || credentials.secret)
  const candidateAuth = [credentials.authorization, fromEncoded, fromPair].find(isValidBasicCredential) || null
  if (!candidateAuth) throw new Error('authorization inválida')
  const pair = extractBasicClientPair(candidateAuth)
  return {
    authorization: candidateAuth,
    basicAuth: fromPair || candidateAuth,
    clientId: credentials.client_id || credentials.id || pair?.clientId || '',
    clientSecret: credentials.client_secret || credentials.secret || pair?.clientSecret || '',
    client,
    platform: credentials.platform === 'ANDROID' ? 'ANDROID' : 'ANDROIDTV',
  }
}

export function extractEtpRtToken(rawInput) {
  const trimmed = String(rawInput || '').trim()
  if (!trimmed) return null
  const cookieMatch = trimmed.match(/(?:^|;\s*)etp_rt=([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:;|$)/i)
  if (cookieMatch) return cookieMatch[1]
  if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(trimmed)) return trimmed
  return null
}

let _lockChain = Promise.resolve()
async function withGlobalLock(fn) {
  const prev = _lockChain
  let release
  _lockChain = new Promise(r => { release = r })
  await prev
  try { return await fn() } finally { release() }
}

// --- Persistencia (cfg, seen, tracks, pending) ---
function loadCfg() {
  try {
    const cfg = JSON.parse(readFileSync(CFG_PATH, 'utf-8'))
    if (cfg.targetJid && !cfg.targetJids) {
      cfg.targetJids = [cfg.targetJid]
      delete cfg.targetJid
      saveCfg(cfg)
    }
    if (!Array.isArray(cfg.targetJids)) cfg.targetJids = cfg.targetJids ? [cfg.targetJids] : []
    cfg.targetJids = [...new Set(cfg.targetJids.filter(j => typeof j === 'string' && j.trim()))]
    return cfg
  } catch { return { targetJids: [] } }
}
function saveCfg(d) { writeJsonAtomic(CFG_PATH, d) }

let DEVICE_ID = (() => {
  if (IS_TEST_CONTEXT) return randomUUID()
  try {
    const cfg = loadCfg()
    if (cfg.deviceId) return cfg.deviceId
    const uuid = randomUUID()
    cfg.deviceId = uuid
    saveCfg(cfg)
    return uuid
  } catch {
    return randomUUID()
  }
})()

function loadSeen() {
  try {
    const ids = JSON.parse(readFileSync(DB_PATH, 'utf-8'))
    return Array.isArray(ids) ? [...new Set(ids.filter(id => typeof id === 'string' && id))] : []
  } catch { return [] }
}
function saveSeen(ids) { writeJsonAtomic(DB_PATH, [...new Set(ids)].slice(-MAX_SEEN)) }

async function fetchCredentialsFrom(url) {
  const res = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': CR_WEB_UA },
    redirect: 'follow',
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const raw = await res.text()
  if (raw.length > 64 * 1024) throw new Error('respuesta demasiado grande')
  return parseCrunchyrollCredentialsPayload(JSON.parse(raw))
}

function applyCredentials(parsed) {
  BASIC_ANON = parsed.authorization
  BASIC_AUTH = parsed.basicAuth || parsed.authorization
  if (parsed.clientId) CLIENT_ID = parsed.clientId
  if (parsed.clientSecret) CLIENT_SECRET = parsed.clientSecret
  CR_UA = buildUserAgent(parsed.client.version, parsed.client.build, parsed.platform || 'ANDROIDTV')
}

function saveCachedRemoteCredentials(parsed, source) {
  if (IS_TEST_CONTEXT) return
  try {
    writeJsonAtomic(CRED_CACHE_PATH, {
      version: `${parsed.client.version} (${parsed.client.build})`,
      client_id: parsed.clientId,
      client_secret: parsed.clientSecret,
      authorization: parsed.authorization,
      platform: parsed.platform || 'ANDROIDTV',
      source,
      savedAt: Date.now(),
    })
  } catch {}
}

async function refreshCredentials(force = false) {
  if (_credRefresh) return _credRefresh
  if (!force && _credCache.exp && Date.now() < _credCache.exp) return

  _credRefresh = (async () => {
    const remoteSources = [
      { name: 'crunchyroll-rs', url: CRUNCHYROLL_RS_ARTIFACTS },
      { name: 'crextractor-tv', url: CREDENTIALS_TV_URL },
      { name: 'crextractor-mobile', url: CREDENTIALS_MOBILE_URL },
    ]
    const errors = []

    for (const src of remoteSources) {
      try {
        const parsed = await fetchCredentialsFrom(src.url)
        applyCredentials(parsed)
        saveCachedRemoteCredentials(parsed, src.name)
        _credCache = { exp: Date.now() + CREDENTIAL_CACHE_MS, source: src.name, lastError: null }
        console.log(`[CR-Notify] Credenciales desde ${src.name} (v${parsed.client.version}, build ${parsed.client.build}).`)
        return
      } catch (err) {
        errors.push(`${src.name}: ${err.message}`)
        console.log(`[CR-Notify] Fuente ${src.name} no disponible (${err.message}); probando respaldo...`)
      }
    }

    for (const [localName, filePath] of [['local', LOCAL_CREDENTIALS_PATH], ['disk-cache', CRED_CACHE_PATH]]) {
      try {
        if (!existsSync(filePath)) continue
        const parsed = parseCrunchyrollCredentialsPayload(JSON.parse(readFileSync(filePath, 'utf-8')))
        applyCredentials(parsed)
        _credCache = {
          exp: Date.now() + CREDENTIAL_CACHE_MS,
          source: localName,
          lastError: errors.join(' | ') || null,
        }
        console.log(`[CR-Notify] Credenciales cargadas desde ${localName} (v${parsed.client.version}, build ${parsed.client.build}).`)
        return
      } catch (localErr) {
        errors.push(`${localName}: ${localErr.message}`)
      }
    }

    const combinedError = errors.join(' | ')
    _credCache.lastError = combinedError || null
    const sourceIsFallback = _credCache.source === 'fallback' || _credCache.source === 'stale'
    if (sourceIsFallback || !isValidBasicCredential(BASIC_ANON)) {
      BASIC_ANON = BASIC_ANON_FALLBACK
      BASIC_AUTH = BASIC_AUTH_FALLBACK
      CLIENT_ID = FALLBACK_CLIENT_ID
      CLIENT_SECRET = FALLBACK_CLIENT_SECRET
      CR_UA = CR_UA_FALLBACK
      _credCache = {
        exp: Date.now() + CREDENTIAL_RETRY_MS,
        source: 'fallback',
        lastError: combinedError || null,
      }
      console.log(`[CR-Notify] Usando credenciales AndroidTV integradas v3.81.0 (${combinedError || 'sin red'}).`)
    } else {
      _credCache.exp = Date.now() + CREDENTIAL_RETRY_MS
      console.log('[CR-Notify] Fuentes remotas no respondieron; se conserva la credencial activa y se reintentará pronto.')
    }
  })().finally(() => {
    _credRefresh = null
  })

  return _credRefresh
}

// --- PreLogin con single-flight (evita múltiples preLogin ante 403 simultáneos) ---
let _cookies = ''
let _cookiesExp = 0
let _preLoginPromise = null

async function preLogin(force = false) {
  if (!force && _cookies && Date.now() < _cookiesExp) return
  if (_preLoginPromise) return _preLoginPromise
  _preLoginPromise = (async () => {
    await refreshCredentials()
    try {
      const res = await tlsFetch(CR_BASE, { headers: { 'User-Agent': CR_UA }, signal: AbortSignal.timeout(10_000) })
      const raw = res.headers.getSetCookie?.() || []
      _cookies = raw.map(c => c.split(';')[0]).join('; ')
      if (!_cookies && res.cookies && typeof res.cookies === 'object') {
        _cookies = Object.entries(res.cookies).map(([k, v]) => `${k}=${v}`).join('; ')
      }
      _cookiesExp = Date.now() + COOKIE_TTL
    } catch {}
  })().finally(() => {
    _preLoginPromise = null
  })
  return _preLoginPromise
}

async function postAuthToken(formParams, { authorization, userAgent = CR_UA, extraCookies = '', timeoutMs = 15_000 } = {}) {
  const cookieHeader = [extraCookies, _cookies].filter(Boolean).join('; ')
  let lastRes = null
  let lastErr = null

  for (const endpoint of CR_AUTH_ENDPOINTS) {
    try {
      const headers = {
        'Authorization': authorization,
        'Accept': 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'User-Agent': userAgent,
        'ETP-Anonymous-ID': ANON_ETP_ID,
      }
      if (cookieHeader) headers['Cookie'] = cookieHeader

      const res = await tlsFetch(endpoint, {
        method: 'POST',
        headers,
        body: new URLSearchParams(formParams).toString(),
        signal: AbortSignal.timeout(timeoutMs),
      })
      lastRes = res
      const ct = String(res.headers.get('content-type') || '').toLowerCase()
      if (res.ok || ((res.status === 400 || res.status === 401) && ct.includes('json'))) {
        return res
      }
    } catch (err) {
      lastErr = err
    }
  }

  if (lastRes) return lastRes
  throw lastErr || new Error('No se pudo conectar con el servidor de autenticación de Crunchyroll')
}

// --- Gestión de tokens con single-flight e invalidación segura ---
let _token = null
let _tokenExp = 0
let _tokenPromise = null

function invalidateToken(usedToken) {
  if (usedToken && _token && _token !== usedToken) return
  _token = null
  _tokenExp = 0
  _cookiesExp = 0
  const cfg = loadCfg()
  if (cfg.loggedIn && (!usedToken || cfg.accessToken === usedToken)) {
    delete cfg.accessToken
    delete cfg.tokenExp
    saveCfg(cfg)
  }
}

async function getAnonToken() {
  if (_token && Date.now() < _tokenExp - 30_000) return _token
  await refreshCredentials()

  const buildAnonParams = (withClient = true) => {
    const params = {
      grant_type: 'client_id',
      scope: 'offline_access',
      device_id: DEVICE_ID,
      device_name: DEVICE_NAME,
      device_type: DEVICE_TYPE,
    }
    if (withClient) {
      params.client_id = CLIENT_ID
      params.client_secret = CLIENT_SECRET
    }
    return params
  }

  let res = await postAuthToken(buildAnonParams(), { authorization: BASIC_ANON })
  let errBody = ''

  if (!res.ok) {
    errBody = await res.text().catch(() => '')
    const isClientInactive = (res.status === 401 || res.status === 400)
      && /client_inactive|invalid_client|invalid_grant|unauthorized/i.test(errBody)

    if (isClientInactive) {
      console.log('[CR-Notify] Credencial anónima rechazada; forzando recarga de fuentes remotas...')
      _credCache.exp = 0
      _credCache.source = 'stale'
      _cookiesExp = 0
      try {
        await refreshCredentials(true)
        await preLogin(true)
        res = await postAuthToken(buildAnonParams(), { authorization: BASIC_ANON })
        if (!res.ok) errBody = await res.text().catch(() => '')
      } catch (refreshErr) {
        console.error('[CR-Notify] Refresh de emergencia falló:', refreshErr.message)
      }
    }

    if (!res.ok && [401, 400, 403].includes(res.status) && BASIC_ANON !== NX_BASIC) {
      console.log('[CR-Notify] Probando Basic NX de respaldo...')
      try {
        await preLogin(true)
        res = await postAuthToken(buildAnonParams(false), { authorization: NX_BASIC, userAgent: NX_UA })
        if (!res.ok) errBody = await res.text().catch(() => '')
      } catch (nxErr) {
        console.error('[CR-Notify] Basic NX falló:', nxErr.message)
      }
    }

    if (!res.ok) {
      const err = new Error(`Auth anónima HTTP ${res.status}: ${errBody.slice(0, 80)}`)
      err.status = res.status
      throw err
    }
  }

  const data = await res.json()
  _token = data.access_token
  _tokenExp = Date.now() + (data.expires_in || 3600) * 1000
  return _token
}

async function loginWithEtpRtToken(rawToken) {
  const etpRt = extractEtpRtToken(rawToken)
  if (!etpRt) throw new Error('Token etp_rt inválido (debe tener formato UUID).')
  const res = await postAuthToken(
    {
      device_id: DEVICE_ID,
      device_type: 'Firefox on Windows',
      grant_type: 'etp_rt_cookie',
    },
    {
      authorization: WEB_BASIC_AUTH,
      userAgent: CR_WEB_UA,
      extraCookies: `etp_rt=${etpRt}`,
      timeoutMs: 20_000,
    },
  )
  if (!res.ok) {
    const e = await res.json().catch(() => ({}))
    throw new Error(e.error_description || e.error || `HTTP ${res.status}`)
  }
  const data = await res.json()
  const cfg = loadCfg()
  Object.assign(cfg, {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || etpRt,
    authGrantMode: 'etp_rt_cookie',
    tokenExp: Date.now() + (data.expires_in || 300) * 1000,
    accountId: data.account_id || null,
    loggedIn: true,
  })
  saveCfg(cfg)
  _token = data.access_token
  _tokenExp = cfg.tokenExp
  return data
}

async function loginWithAccount(emailOrToken, password) {
  const maybeEtpRt = !password ? extractEtpRtToken(emailOrToken) : extractEtpRtToken(`${emailOrToken} ${password}`)
  if (maybeEtpRt) return loginWithEtpRtToken(maybeEtpRt)

  await refreshCredentials()
  const res = await postAuthToken(
    {
      grant_type: 'password',
      username: emailOrToken,
      password,
      scope: 'offline_access',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      device_id: DEVICE_ID,
      device_name: DEVICE_NAME,
      device_type: DEVICE_TYPE,
    },
    { authorization: BASIC_AUTH, timeoutMs: 20_000 },
  )
  if (!res.ok) {
    const e = await res.json().catch(() => ({}))
    const reason = e.error_description || e.error || `HTTP ${res.status}`
    throw new Error(`${reason} (también puedes usar .crlogin <etp_rt> desde las cookies del navegador)`)
  }
  const data = await res.json()
  const cfg = loadCfg()
  Object.assign(cfg, {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || null,
    authGrantMode: 'refresh_token',
    tokenExp: Date.now() + (data.expires_in || 300) * 1000,
    accountId: data.account_id || null,
    loggedIn: true,
  })
  saveCfg(cfg)
  _token = data.access_token
  _tokenExp = cfg.tokenExp
  return data
}

function readAniDLRefreshToken() {
  const candidates = [
    process.env.ANIDL_DIR,
    process.env.ZERO_TWO_ANIDL_DIR,
    join(os.homedir(), 'anidl'),
    join(__dirname, '../anime'),
    join(__dirname, '../../../anidl'),
  ].filter(Boolean)

  for (const dir of candidates) {
    const ymlPath = join(dir, 'config', 'cr_token.yml')
    try {
      if (!existsSync(ymlPath)) continue
      const content = readFileSync(ymlPath, 'utf-8')
      const match = content.match(/^\s*refresh_token\s*:\s*['"]?([A-Za-z0-9._-]+)['"]?/m)
      if (match?.[1]) return match[1].trim()
    } catch {}
  }
  return null
}

async function tryRefreshGrant(refreshToken, preferWeb = false) {
  await refreshCredentials()
  const attempts = preferWeb
    ? ['etp_rt_cookie', 'refresh_token']
    : ['refresh_token', 'etp_rt_cookie']

  let lastStatus = 0
  let lastBody = ''
  for (const mode of attempts) {
    const res = mode === 'etp_rt_cookie'
      ? await postAuthToken(
          { device_id: DEVICE_ID, device_type: 'Firefox on Windows', grant_type: 'etp_rt_cookie' },
          { authorization: WEB_BASIC_AUTH, userAgent: CR_WEB_UA, extraCookies: `etp_rt=${refreshToken}` },
        )
      : await postAuthToken(
          {
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
            scope: 'offline_access',
            client_id: CLIENT_ID,
            client_secret: CLIENT_SECRET,
            device_id: DEVICE_ID,
            device_name: DEVICE_NAME,
            device_type: DEVICE_TYPE,
          },
          { authorization: BASIC_AUTH },
        )

    if (res.ok) {
      const data = await res.json()
      return { ok: true, data, mode }
    }
    lastStatus = res.status
    lastBody = await res.text().catch(() => '')
  }
  return { ok: false, status: lastStatus, body: lastBody }
}

async function refreshAccountToken() {
  const cfg = loadCfg()
  const preferWeb = cfg.authGrantMode === 'etp_rt_cookie'

  const candidateTokens = [cfg.refreshToken, readAniDLRefreshToken()]
    .filter((tok, idx, arr) => typeof tok === 'string' && tok.trim() && arr.indexOf(tok) === idx)

  let hadTransientError = false
  for (const candidate of candidateTokens) {
    let attempt = await tryRefreshGrant(candidate, preferWeb)
    if (!attempt.ok && (attempt.status === 401 || /invalid_client|client_inactive/i.test(attempt.body))) {
      await refreshCredentials(true)
      attempt = await tryRefreshGrant(candidate, preferWeb)
    }
    if (attempt.ok) {
      const { data, mode } = attempt
      cfg.accessToken = data.access_token
      cfg.refreshToken = data.refresh_token || candidate
      cfg.authGrantMode = mode
      cfg.tokenExp = Date.now() + (data.expires_in || 300) * 1000
      cfg.loggedIn = true
      saveCfg(cfg)
      _token = data.access_token
      _tokenExp = cfg.tokenExp
      console.log(`[CR-Notify] Token de cuenta renovado (${mode}).`)
      return _token
    }
    if (attempt.status === 429 || attempt.status >= 500 || attempt.status === 403) {
      hadTransientError = true
    }
  }

  // No borrar la sesión por un 429/5xx/Cloudflare temporal: solo si fue rechazo real de OAuth.
  if (hadTransientError) {
    throw Object.assign(new Error('No se pudo renovar el token de cuenta por fallo temporal de Crunchyroll'), { status: 503 })
  }

  delete cfg.accessToken
  delete cfg.refreshToken
  delete cfg.tokenExp
  delete cfg.authGrantMode
  cfg.loggedIn = false
  saveCfg(cfg)
  _token = null
  _tokenExp = 0
  console.log('[CR-Notify] El refresh_token guardado expiró o fue revocado; continuando en modo anónimo (usa .crlogin para vincular otra sesión).')
  return getAnonToken()
}

async function getToken() {
  if (_token && Date.now() < _tokenExp - 30_000) return _token
  if (_tokenPromise) return _tokenPromise

  _tokenPromise = (async () => {
    const cfg = loadCfg()
    if (cfg.loggedIn) {
      if (_token && Date.now() < _tokenExp - 30_000) return _token
      if (cfg.accessToken && cfg.tokenExp && Date.now() < cfg.tokenExp - 30_000) {
        _token = cfg.accessToken
        _tokenExp = cfg.tokenExp
        return _token
      }
      return refreshAccountToken()
    }
    return getAnonToken()
  })().finally(() => {
    _tokenPromise = null
  })

  return _tokenPromise
}

function parseRetryAfterMs(res, fallbackMs) {
  const raw = res.headers?.get?.('retry-after')
  if (!raw) return fallbackMs
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(30_000, Math.max(500, seconds * 1000))
  const dateMs = Date.parse(raw)
  if (Number.isFinite(dateMs)) return Math.min(30_000, Math.max(500, dateMs - Date.now()))
  return fallbackMs
}

async function crFetch(path, params = {}, base = CR_BETA, timeoutMs = 20_000) {
  const url = new URL(`${base}${path}`)
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v))
  let lastErr = null

  for (let attempt = 0; attempt < 3; attempt++) {
    // Circuit breaker: si otra petición ya disparó 429, no seguir golpeando la API.
    const cooldownLeft = _rateLimitUntil - Date.now()
    if (cooldownLeft > 0) {
      const err = new Error(`CR API en pausa por rate-limit (${Math.ceil(cooldownLeft / 1000)}s) → ${path}`)
      err.status = 429
      throw err
    }

    const token = await getToken()
    const headers = { 'Authorization': `Bearer ${token}`, 'User-Agent': CR_UA, 'Accept': 'application/json' }
    if (_cookies) headers['Cookie'] = _cookies

    let res
    try {
      res = await tlsFetch(url.toString(), {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      lastErr = new Error(`CR API red/timeout → ${path}: ${err.message}`)
      if (attempt < 2) { await delay(1000 * (attempt + 1)); continue }
      throw lastErr
    }

    if (res.ok) return res.json()

    if (res.status === 401 && attempt < 2) {
      invalidateToken(token)
      continue
    }

    if (res.status === 403 && attempt === 0) {
      _cookies = ''
      _cookiesExp = 0
      try { await preLogin(true) } catch {}
      continue
    }

    if (res.status === 429) {
      const waitMs = parseRetryAfterMs(res, 15_000)
      _rateLimitUntil = Math.max(_rateLimitUntil, Date.now() + waitMs)
      const detail = (await res.text().catch(() => '')).slice(0, 120)
      const err = new Error(`CR API HTTP 429 → ${path}${detail ? `: ${detail}` : ''}`)
      err.status = 429
      err.retryAfterMs = waitMs
      throw err
    }

    if (res.status >= 500 && attempt < 2) {
      await delay(1200 * (attempt + 1))
      continue
    }

    const detail = (await res.text().catch(() => '')).slice(0, 120)
    const err = new Error(`CR API HTTP ${res.status} → ${path}${detail ? `: ${detail}` : ''}`)
    err.status = res.status
    throw err
  }
  throw lastErr || new Error(`CR API no pudo completar la petición → ${path}`)
}

function extractImage(images = {}) {
  const candidates = Object.values(images)
    .flat(Infinity)
    .filter(Boolean)
    .map(item => {
      if (typeof item === 'string') return { source: item, width: 0, height: 0 }
      if (typeof item !== 'object') return null
      return {
        source: item.source || item.url || '',
        width: Number(item.width) || 0,
        height: Number(item.height) || 0,
      }
    })
    .filter(item => item?.source)

  return candidates
    .sort((a, b) => (b.width * b.height || b.width) - (a.width * a.height || a.width))[0]?.source || ''
}

export function upscaleCrImageUrl(url) {
  const clean = String(url || '').trim()
  if (!clean || !clean.includes('crunchyroll.com/imgsrv/')) return clean
  return clean.replace(/\/(\d+)x(\d+)\//, (m, w, h) => {
    const scale = Math.min(2, 1920 / Math.max(Number(w), Number(h)))
    if (scale <= 1) return m
    return `/${Math.round(Number(w) * scale)}x${Math.round(Number(h) * scale)}/`
  })
}

function normalizeEpisode(p) {
  const meta = p.episode_metadata || {}
  const airRaw = p.premium_available_date || p.availability_starts || p.episode_air_date || ''
  const airTime = airRaw ? new Date(airRaw).getTime() : 0
  const epNum = p.episode_number ?? meta.episode_number ?? null
  const epId = p.id || ''
  const slug = p.slug_title || meta.slug_title || ''

  let locale = p.audio_locale || meta.audio_locale || ''
  if (!locale && Array.isArray(meta.audio_locales) && meta.audio_locales.length) {
    locale = meta.audio_locales[0]
  }
  locale = normalizeLocale(locale)
  if (!locale) locale = localeFromId(epId)

  let seriesName = p.series_title || meta.series_title || ''
  const seasonTitle = p.season_title || meta.season_title || ''
  if (seasonTitle && seriesName && !seriesName.includes(seasonTitle) && !seasonTitle.startsWith(seriesName)) {
    seriesName += ` ${seasonTitle}`
  }
  if (!seriesName.trim()) seriesName = p.title || 'Anime Desconocido'

  const subLocales = [...new Set([
    ...(Array.isArray(p.subtitle_locales) ? p.subtitle_locales : []),
    ...(Array.isArray(meta.subtitle_locales) ? meta.subtitle_locales : []),
  ].map(normalizeSubLocale).filter(Boolean))]
  const seasonNumberRaw = p.season_number ?? meta.season_number ?? null
  const seasonNumber = seasonNumberRaw === null || seasonNumberRaw === '' ? null : Number(seasonNumberRaw)

  return {
    id: epId,
    series: seriesName.trim(),
    seriesTitleEn: '',
    seriesId: p.series_id || meta.series_id || '',
    seasonId: p.season_id || meta.season_id || '',
    seasonNumber: Number.isFinite(seasonNumber) ? seasonNumber : null,
    seasonTitle: seasonTitle || '',
    description: String(p.description || meta.description || '').trim(),
    subLocales,
    epTitle: p.title || '',
    epNum: epNum !== null ? epNum : 'Especial',
    link: `https://www.crunchyroll.com/watch/${epId}${slug ? `/${slug}` : ''}`,
    audioLocale: locale,
    image: upscaleCrImageUrl(extractImage(p.images)),
    airTime,
    versions: extractVersions(p, meta),
  }
}

const FLAG = {
  'ja-JP': '🇯🇵', 'en-US': '🇺🇸', 'es-419': '🇲🇽', 'es-LA': '🇲🇽', 'es-ES': '🇪🇸', 'pt-BR': '🇧🇷',
  'fr-FR': '🇫🇷', 'de-DE': '🇩🇪', 'it-IT': '🇮🇹', 'ru-RU': '🇷🇺', 'ar-SA': '🇸🇦',
  'hi-IN': '🇮🇳', 'id-ID': '🇮🇩', 'ko-KR': '🇰🇷', 'ms-MY': '🇲🇾', 'th-TH': '🇹🇭',
  'vi-VN': '🇻🇳', 'yue-HK': '🇭🇰', 'zh-CN': '🇨🇳', 'zh-TW': '🇹🇼', 'en-GB': '🇬🇧',
}
const LOCALE_NAME = {
  'ja-JP': 'Japonés', 'en-US': 'Inglés', 'es-419': 'Español Latino', 'es-LA': 'Español Latino', 'es-ES': 'Castellano',
  'pt-BR': 'Portugués', 'fr-FR': 'Francés', 'de-DE': 'Alemán', 'it-IT': 'Italiano', 'ru-RU': 'Ruso', 'ar-SA': 'Árabe',
  'hi-IN': 'Hindi', 'id-ID': 'Indonesio', 'ko-KR': 'Coreano', 'ms-MY': 'Malayo', 'th-TH': 'Tailandés',
  'vi-VN': 'Vietnamita', 'yue-HK': 'Cantonés', 'zh-CN': 'Chino', 'zh-TW': 'Chino (Taiwán)', 'en-GB': 'Inglés',
}
const SUB_LOCALE_NAME = {
  'ja-JP': 'Japonés', 'en-US': 'Inglés', 'en-GB': 'Inglés', 'es-419': 'Español Latino', 'es-LA': 'Español Latino',
  'es-ES': 'Español Castellano', 'pt-BR': 'Portugués BR', 'fr-FR': 'Francés', 'de-DE': 'Alemán', 'it-IT': 'Italiano',
  'ru-RU': 'Ruso', 'ar-SA': 'Árabe', 'hi-IN': 'Hindi', 'id-ID': 'Indonesio', 'ko-KR': 'Coreano', 'ms-MY': 'Malayo',
  'th-TH': 'Tailandés', 'vi-VN': 'Vietnamita', 'yue-HK': 'Cantonés', 'zh-CN': 'Chino', 'zh-TW': 'Chino TW',
}
function normalizeSubLocale(code) {
  const c = String(code || '').trim().replace(/_/g, '-')
  if (!c) return ''
  if (c.toLowerCase() === 'es-la') return 'es-419'
  const [lang, region] = c.split('-')
  return region ? `${lang.toLowerCase()}-${region.length === 2 ? region.toUpperCase() : region}` : lang.toLowerCase()
}
const ALLOWED_LOCALES = new Set(['ja-JP', 'es-419', 'es-LA', 'es-ES'])
const IGNORED_LOCALES = new Set(['zh-TW'])

const LOCALE_ALIASES = {
  'es-419': 'es-419', 'es-la': 'es-419', 'es-mx': 'es-419', 'es-latam': 'es-419', 'es-us': 'es-419', 'es-ar': 'es-419', 'es-co': 'es-419', 'es-cl': 'es-419', 'es-pe': 'es-419',
  es419: 'es-419', esla: 'es-419', eses: 'es-ES',
  'es-es': 'es-ES', es: 'es-ES',
  ja: 'ja-JP', jajp: 'ja-JP', 'ja-jp': 'ja-JP',
  zh: 'zh-CN', zhcn: 'zh-CN', zhhans: 'zh-CN', 'zh-cn': 'zh-CN', 'zh-hans': 'zh-CN', 'zh-sg': 'zh-CN', 'zh-my': 'zh-CN',
  zhtw: 'zh-TW', zhhant: 'zh-TW', 'zh-tw': 'zh-TW', 'zh-hant': 'zh-TW', 'zh-hk': 'zh-TW',
  ko: 'ko-KR', kokr: 'ko-KR', 'ko-kr': 'ko-KR',
  en: 'en-US', enus: 'en-US', 'en-us': 'en-US', engb: 'en-GB', 'en-gb': 'en-GB',
}
const LOCALE_LABELS = {
  castilian: 'es-ES', castellano: 'es-ES', 'espanol espana': 'es-ES', 'español españa': 'es-ES', 'spanish spain': 'es-ES',
  'latin spanish': 'es-419', 'latam spanish': 'es-419', 'spanish latin america': 'es-419', 'espanol latino': 'es-419', 'español latino': 'es-419',
  japanese: 'ja-JP', japonés: 'ja-JP', japones: 'ja-JP',
  chinese: 'zh-CN', chino: 'zh-CN', 'simplified chinese': 'zh-CN', 'traditional chinese': 'zh-TW',
  korean: 'ko-KR', coreano: 'ko-KR',
  english: 'en-US', inglés: 'en-US', ingles: 'en-US',
}
function localeKey(value) {
  return String(value).trim().replace(/_/g, '-').replace(/[()]/g, '').replace(/\s+/g, ' ').toLowerCase()
}
function normalizeLocale(code) {
  if (typeof code !== 'string') return ''
  const raw = code.trim().replace(/_/g, '-')
  if (!raw) return ''
  const key = localeKey(raw)
  if (LOCALE_ALIASES[key]) return LOCALE_ALIASES[key]
  if (LOCALE_LABELS[key]) return LOCALE_LABELS[key]
  const [lang, region] = raw.split('-')
  return region ? `${lang.toLowerCase()}-${region.length === 2 ? region.toUpperCase() : region}` : lang.toLowerCase()
}
const KNOWN_LOCALES = new Set([
  'ja-JP', 'en-US', 'en-GB', 'es-419', 'es-LA', 'es-ES', 'pt-BR', 'fr-FR',
  'de-DE', 'it-IT', 'ru-RU', 'ar-SA', 'hi-IN', 'id-ID', 'ko-KR', 'ms-MY',
  'th-TH', 'vi-VN', 'yue-HK', 'zh-CN', 'zh-TW',
])
function localeFromId(id) {
  const compact = String(id || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
  const suffixAliases = {
    ES419: 'es-419', ESLA: 'es-419', ESES: 'es-ES',
    JAJP: 'ja-JP', ZHCN: 'zh-CN', ZHHANS: 'zh-CN', ZHTW: 'zh-TW', ZHHANT: 'zh-TW', KOKR: 'ko-KR',
  }
  for (const [suffix, locale] of Object.entries(suffixAliases)) {
    if (compact.endsWith(suffix)) return locale
  }
  const match = /^[A-Z]{2}\d+([A-Z]{2})([A-Z]{2}|\d{3})$/.exec(compact)
  if (!match) return ''
  const candidate = normalizeLocale(`${match[1]}-${match[2]}`)
  return KNOWN_LOCALES.has(candidate) ? candidate : ''
}
function extractVersions(item, meta) {
  const raw = [
    ...(Array.isArray(item?.versions) ? item.versions : []),
    ...(Array.isArray(meta.versions) ? meta.versions : []),
  ]
  const byGuid = new Map()
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const guid = typeof entry.guid === 'string' && entry.guid.trim()
      ? entry.guid.trim()
      : (typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : '')
    const audioLocale = normalizeLocale(entry.audio_locale || entry.audioLocale || entry.audio_language || '')
    if (!guid || !audioLocale || IGNORED_LOCALES.has(audioLocale)) continue
    if (!byGuid.has(guid)) {
      byGuid.set(guid, { guid, audioLocale, original: Boolean(entry.original) })
    }
  }
  return [...byGuid.values()]
}

function formatCaption(ep, notification = null) {
  const audioFlag = FLAG[ep.audioLocale] || '🌐'
  const localeName = LOCALE_NAME[ep.audioLocale] || ep.audioLocale || 'Desconocido'
  const epLine = ep.epTitle ? `Episodio ${ep.epNum} - ${ep.epTitle}` : `Episodio ${ep.epNum}`
  const lines = ['🆕 *New Episode*', '']
  if (notification?.type === 'tracks') {
    const changes = []
    if (notification.addedAudioLocale) {
      changes.push(`🔮 Audio: ${LOCALE_NAME[notification.addedAudioLocale] || notification.addedAudioLocale} ${FLAG[notification.addedAudioLocale] || '🌐'}`)
    }
    if (notification.addedSubLocales?.length) {
      changes.push(`📄 Subtítulos: ${notification.addedSubLocales.map(c => `${SUB_LOCALE_NAME[c] || LOCALE_NAME[c] || c} ${FLAG[c] || '🌐'}`).join(', ')}`)
    }
    if (changes.length) lines.push('*🆕 Nuevas pistas disponibles*', ...changes, '')
  }
  lines.push(`📺 *${ep.series}*`)
  if (ep.seriesTitleEn && ep.seriesTitleEn.trim() && ep.seriesTitleEn.trim() !== ep.series.trim()) {
    lines.push(`📺 *${ep.seriesTitleEn.trim()}*`)
  }
  lines.push('')
  if (ep.seasonNumber !== null && ep.seasonNumber !== undefined) lines.push(`📂 *Temporada: ${ep.seasonNumber}*`)
  lines.push(`🎬 *${epLine}*`, '')
  if (ep.seriesId) lines.push(`*📂 Serie_ID:* \`${ep.seriesId}\``)
  if (ep.seasonId) lines.push(`*📂 Season_ID:* \`${ep.seasonId}\``)
  if (ep.id) lines.push(`*📂 Episode_ID:* \`${ep.id}\``)
  if (ep.seriesId || ep.seasonId || ep.id) lines.push('')
  lines.push(`*🔮 Audio:* ${localeName} ${audioFlag}`)
  const audioSub = ep.audioLocale === 'es-LA' ? 'es-419' : ep.audioLocale
  const matchingSub = audioSub ? (ep.subLocales || []).find(c => c === audioSub) : null
  const subLabels = matchingSub
    ? [`${SUB_LOCALE_NAME[matchingSub] || LOCALE_NAME[matchingSub] || matchingSub} ${FLAG[matchingSub] || '🌐'}`]
    : (ep.subLocales || [])
        .map(code => `${SUB_LOCALE_NAME[code] || LOCALE_NAME[code] || code} ${FLAG[code] || '🌐'}`)
  if (subLabels.length) {
    lines.push('*📄 Subtítulos:*', `> ${subLabels.join(', ')}`, '')
  }
  if (ep.description) lines.push(`💬 ${ep.description}`, '')
  lines.push(`📰 ${ep.link}`)
  return lines.join('\n')
}

function getPageCount() {
  const pages = Number(process.env.CR_PAGES ?? 1)
  return Number.isFinite(pages) && pages > 0 ? Math.floor(pages) : 1
}

const DEEP_SCAN_INTERVAL_MS = 10 * 60_000
const DEEP_SCAN_PAGES = Math.max(4, envNum('CR_DEEP_SCAN_PAGES', 4, 1))

// --- Títulos en Romaji (MAL → AniList → Kitsu) ---
const TITLE_CACHE_PATH = join(TMP_DIR, 'titles-cache.json')
const TITLE_CACHE_TTL_MS = 30 * 24 * 60 * 60_000
const TITLE_CACHE_NO_MATCH_TTL_MS = 6 * 60 * 60_000
const TITLE_CACHE_MAX_ENTRIES = 1000
let _titleCache = null
let _titleLastCall = 0
const _titleInFlight = new Map()

function loadTitleCache() {
  if (_titleCache) return _titleCache
  try { _titleCache = JSON.parse(readFileSync(TITLE_CACHE_PATH, 'utf-8')) } catch { _titleCache = {} }
  if (!_titleCache || typeof _titleCache !== 'object') _titleCache = {}
  return _titleCache
}
function saveTitleCache() {
  try {
    const entries = Object.entries(_titleCache)
      .sort((a, b) => (a[1]?.savedAt || 0) - (b[1]?.savedAt || 0))
      .slice(-TITLE_CACHE_MAX_ENTRIES)
    _titleCache = Object.fromEntries(entries)
    writeJsonAtomic(TITLE_CACHE_PATH, _titleCache)
  } catch {}
}
function normalizeTitleKey(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(season|temporada)\s*\d+\b/g, ' ')
    .replace(/\s+/g, ' ').trim()
}
function titleSimilarity(a, b) {
  const ta = new Set(normalizeTitleKey(a).split(' ').filter(Boolean))
  const tb = new Set(normalizeTitleKey(b).split(' ').filter(Boolean))
  if (!ta.size || !tb.size) return 0
  let overlap = 0
  for (const t of ta) if (tb.has(t)) overlap++
  return (2 * overlap) / (ta.size + tb.size)
}
const ROMAN_NUMERAL_VALUES = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 }
function romanToInt(roman) {
  const s = String(roman || '').toUpperCase()
  if (!/^[IVXLCDM]+$/.test(s)) return null
  let total = 0, prev = 0
  for (let i = s.length - 1; i >= 0; i--) {
    const v = ROMAN_NUMERAL_VALUES[s[i]]
    if (v < prev) total -= v
    else { total += v; prev = v }
  }
  return total > 0 ? total : null
}
function seasonFromRoman(s) {
  const str = String(s || '')
  const m = str.match(/\bseason\s+([ivxlcdm]+)\b/i) || str.match(/\b([ivxlcdm]+)\s+season\b/i) || str.match(/\b([ivxlcdm]+)$/i)
  if (!m) return null
  const n = romanToInt(m[1])
  return n !== null && n > 1 ? n : null
}
function seasonOfTitle(s) {
  const m = String(s || '').match(/\b(?:season|temporada)\s*(\d+)\b|(\d+)(?:st|nd|rd|th)\s+season\b|\bs\s*(\d+)\b/i)
  if (m) {
    const n = Number(m[1] || m[2] || m[3])
    if (Number.isFinite(n) && n > 0) return n
  }
  return seasonFromRoman(s)
}

// Espaciado entre inicios de consultas de títulos (150 ms por defecto,
// ajustable con CR_TITLE_PACE_MS), serializado con una cadena de promesas
// para que varios trabajadores concurrentes no arranquen a la vez. Kitsu no
// publica un límite explícito (uso justo); 150 ms sigue siendo conservador.
let _titlePace = Promise.resolve()
async function paceTitleCall() {
  const prev = _titlePace
  let release
  _titlePace = new Promise(r => { release = r })
  await prev
  const wait = TITLE_PACE_MS - (Date.now() - _titleLastCall)
  if (wait > 0) await delay(wait)
  _titleLastCall = Date.now()
  release()
}
function cleanTitleQuery(seriesName) {
  return String(seriesName).replace(/\s*\b(season|temporada)\s*\d+\b.*$/i, '').trim() || seriesName
}

function pickBestTitleCandidate(list, seriesName, wantedSeason, getCandidates) {
  let best = null, bestScore = -Infinity, bestDice = 0
  for (const item of list) {
    const candidates = getCandidates(item)
    const dice = Math.max(0, ...candidates.map(c => titleSimilarity(seriesName, c || '')))
    let score = dice
    if (wantedSeason !== null) {
      const candSeason = candidates.map(seasonOfTitle).find(n => n !== null) ?? null
      if (candSeason === wantedSeason) score += 0.35
      else if (candSeason !== null) score -= 0.5
    }
    if (score > bestScore) { bestScore = score; bestDice = dice; best = item }
  }
  return best && bestDice >= 0.34 ? best : null
}

async function getAnilistTitle(seriesName, seasonHint = null) {
  const query = cleanTitleQuery(seriesName)
  const wantedSeason = seasonOfTitle(seriesName) ?? (Number(seasonHint) > 0 ? Number(seasonHint) : null)
  const res = await fetch('https://graphql.anilist.co', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': CR_WEB_UA },
    body: JSON.stringify({
      query: 'query ($search: String) { Page(perPage: 5) { media(search: $search, type: ANIME) { title { romaji english native } synonyms coverImage { large extraLarge } } } }',
      variables: { search: query },
    }),
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) throw new Error(`AniList HTTP ${res.status}`)
  const json = await res.json()
  const list = Array.isArray(json?.data?.Page?.media) ? json.data.Page.media : []
  const best = pickBestTitleCandidate(list, seriesName, wantedSeason, (item) => {
    const t = item?.title || {}
    return [t.romaji, t.english, t.native, ...(Array.isArray(item?.synonyms) ? item.synonyms : [])]
  })
  if (!best) return null
  const t = best.title || {}
  return {
    romaji: String(t.romaji || '').trim() || null,
    english: String(t.english || '').trim() || null,
    cover: String(best.coverImage?.extraLarge || best.coverImage?.large || '').trim() || null,
  }
}

const MAL_CLIENT_ID_PATH = join(TMP_DIR, 'mal-client-id.txt')
let _malClientId = undefined
function getMalClientId() {
  if (typeof globalThis.__crMalClientId === 'string') return globalThis.__crMalClientId.trim() || null
  if (_malClientId !== undefined) return _malClientId
  try { _malClientId = readFileSync(MAL_CLIENT_ID_PATH, 'utf-8').trim() || null }
  catch { _malClientId = null }
  return _malClientId
}
// MAL sugiere no pasar de ~1 petición/s: su propio espaciado (250 ms por
// defecto, ajustable con CR_MAL_PACE_MS), aparte del de AniList/Kitsu.
let _malPace = Promise.resolve()
let _malLastCall = 0
async function paceMalCall() {
  const prev = _malPace
  let release
  _malPace = new Promise(r => { release = r })
  await prev
  const wait = MAL_PACE_MS - (Date.now() - _malLastCall)
  if (wait > 0) await delay(wait)
  _malLastCall = Date.now()
  release()
}

async function getMalOfficialTitle(seriesName, seasonHint = null) {
  const clientId = getMalClientId()
  if (!clientId) return null
  const query = cleanTitleQuery(seriesName)
  const wantedSeason = seasonOfTitle(seriesName) ?? (Number(seasonHint) > 0 ? Number(seasonHint) : null)
  const res = await fetch(`https://api.myanimelist.net/v2/anime?q=${encodeURIComponent(query)}&limit=5&fields=title,alternative_titles,main_picture`, {
    headers: { Accept: 'application/json', 'X-MAL-CLIENT-ID': clientId, 'User-Agent': CR_WEB_UA },
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) throw new Error(`MAL HTTP ${res.status}`)
  const json = await res.json()
  const list = (Array.isArray(json?.data) ? json.data : []).map(d => d?.node).filter(Boolean)
  const best = pickBestTitleCandidate(list, seriesName, wantedSeason, (item) => {
    const alt = item?.alternative_titles || {}
    return [item?.title, alt.en, ...(Array.isArray(alt.synonyms) ? alt.synonyms : []), alt.ja]
  })
  if (!best) return null
  const alt = best.alternative_titles || {}
  const pic = best.main_picture || {}
  return {
    romaji: String(best.title || '').trim() || null,
    english: String(alt.en || '').trim() || null,
    cover: String(pic.large || pic.medium || '').trim() || null,
  }
}

async function getKitsuTitle(seriesName, seasonHint = null) {
  const query = cleanTitleQuery(seriesName)
  const wantedSeason = seasonOfTitle(seriesName) ?? (Number(seasonHint) > 0 ? Number(seasonHint) : null)
  const res = await fetch(`https://kitsu.app/api/edge/anime?filter%5Btext%5D=${encodeURIComponent(query)}&page%5Blimit%5D=5`, {
    headers: { Accept: 'application/vnd.api+json', 'User-Agent': CR_WEB_UA },
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) throw new Error(`Kitsu HTTP ${res.status}`)
  const json = await res.json()
  const list = Array.isArray(json?.data) ? json.data : []
  const best = pickBestTitleCandidate(list, seriesName, wantedSeason, (item) => {
    const attrs = item?.attributes || {}
    const titles = attrs.titles || {}
    return [titles.en_jp, attrs.canonicalTitle, titles.en, titles.ja_jp]
  })
  if (!best) return null
  const attrs = best.attributes || {}
  const titles = attrs.titles || {}
  const poster = attrs.posterImage || {}
  return {
    romaji: String(titles.en_jp || attrs.canonicalTitle || '').trim() || null,
    english: String(titles.en || '').trim() || null,
    cover: String(poster.original || poster.large || '').trim() || null,
  }
}

async function getSeriesTitle(seriesName, seasonNumber = null) {
  const baseKey = normalizeTitleKey(seriesName)
  if (!baseKey) return null
  const seasonHint = Number(seasonNumber) > 0 ? Number(seasonNumber) : null
  const key = baseKey + (seasonHint && seasonHint > 1 ? `::s${seasonHint}` : '')
  const cache = loadTitleCache()
  const hit = cache[key]
  const hasCover = (e) => e && 'cover' in e
  const isLargeFieldCover = (e) => typeof e?.cover === 'string' && e.cover.includes('/cover/medium/')
  if (hit && hasCover(hit) && !isLargeFieldCover(hit)) {
    const ttl = hit.romaji ? TITLE_CACHE_TTL_MS : TITLE_CACHE_NO_MATCH_TTL_MS
    if (Date.now() - (hit.savedAt || 0) < ttl) return hit
  }
  for (const entry of Object.values(cache)) {
    if (entry?.romaji && hasCover(entry) && !isLargeFieldCover(entry) && normalizeTitleKey(entry.romaji) === baseKey) return entry
  }
  if (_titleInFlight.has(key)) return _titleInFlight.get(key)
  const task = (async () => {
    let result = null
    let errored = false
    // Solo esperar el espaciado de MAL si realmente hay Client ID configurado.
    if (getMalClientId()) {
      try {
        await paceMalCall()
        result = await getMalOfficialTitle(seriesName, seasonHint)
      } catch (err) {
        errored = true
        console.warn(`[CR-Notify] MAL no disponible para "${seriesName}": ${err.message}`)
      }
    }
    if (!result?.romaji) {
      try {
        await paceTitleCall()
        result = await getAnilistTitle(seriesName, seasonHint)
      } catch (err) {
        errored = true
        console.warn(`[CR-Notify] AniList no disponible para "${seriesName}": ${err.message}`)
      }
    }
    if (!result?.romaji) {
      try {
        await paceTitleCall()
        result = await getKitsuTitle(seriesName, seasonHint)
      } catch (err) {
        errored = true
        console.warn(`[CR-Notify] Kitsu no disponible para "${seriesName}": ${err.message}`)
      }
    }
    if (!result?.romaji && errored) return null
    const entry = { romaji: result?.romaji || null, english: result?.english || null, cover: result?.cover || null, savedAt: Date.now() }
    cache[key] = entry
    saveTitleCache()
    return entry
  })().finally(() => { _titleInFlight.delete(key) })
  _titleInFlight.set(key, task)
  return task
}

async function enrichWithSeriesTitles(episodes) {
  let next = 0
  const workers = Array.from({ length: Math.min(4, episodes.length) }, async () => {
    while (next < episodes.length) {
      const ep = episodes[next++]
      try {
        const t = await getSeriesTitle(ep.series, ep.seasonNumber)
        if (t?.romaji && t.romaji !== ep.series) ep.series = t.romaji
        if (t?.english && t.english !== ep.series) ep.seriesTitleEn = t.english
        if (t?.cover) ep.coverImage = t.cover
      } catch {}
    }
  })
  await Promise.all(workers)
}

// Un error HTTP reintentable (Cloudflare 403, 429, 5xx...) o de red en el
// browse de www permite caer a beta-api. Igual que Rem (browsePage).
const BROWSE_RETRYABLE_HTTP = /CR API HTTP (?:400|403|404|405|429|5\d\d)/
function isBrowseRetryable(err) {
  const msg = err?.message || ''
  if (BROWSE_RETRYABLE_HTTP.test(msg)) return true
  if (/sin data\/items/.test(msg)) return true
  return /red\/timeout|network|econn|etimedout|socket hang up|fetch failed/i.test(msg)
}

async function fetchBrowsePage(locale, pageIndex, pageSize = 100) {
  const baseParams = {
    start: String(pageIndex * pageSize),
    sort_by: 'newly_added',
    type: 'episode',
    locale,
  }
  // www primero (como Rem): su browse incluye episodios que beta-api no
  // devuelve (p. ej. Gensou Suikoden T1 Ep 10, GE00393484JAJP, visto en el
  // `crlist de Rem y ausente en beta-api). Si www falla, caer a beta-api.
  for (const base of [CR_BASE, CR_BETA]) {
    const params = base === CR_BASE
      ? { ...baseParams, n: String(pageSize) }
      : { ...baseParams, count: String(pageSize) }
    try {
      const json = await crFetch('/content/v2/discover/browse', params, base, BROWSE_TIMEOUT_MS)
      const data = Array.isArray(json?.data) ? json.data : Array.isArray(json?.items) ? json.items : null
      if (!data) throw new Error(`Página ${pageIndex + 1} de browse (${locale}) sin data/items.`)
      return data
    } catch (err) {
      if (base === CR_BASE && isBrowseRetryable(err)) {
        console.warn(`[CR-Notify] Browse www (${locale}) falló, probando beta-api: ${err.message}`)
        continue
      }
      throw err
    }
  }
  throw new Error(`Página ${pageIndex + 1} de browse (${locale}) sin data/items.`)
}

/**
 * Paginación adaptativa:
 * - Lee al menos `minPages` páginas.
 * - Si hay `seenSet` y la última página leída NO contiene ningún episodio ya visto
 *   (por ejemplo, una avalancha de doblajes desplazó los estrenos fuera de la página 1),
 *   avanza automáticamente hasta encontrar solapamiento con `seenSet` o alcanzar `maxPages`.
 * - Pide `es-419` y `en-US` por página (concurrencia máx. 2, en vez de 8 de golpe)
 *   y tolera fallos puntuales de `en-US` siempre que `es-419` responda bien.
 */
async function fetchBrowseEpisodes(minPages = getPageCount(), { maxPages = minPages, seenSet = null } = {}) {
  const pageSize = 100
  const esRows = []
  const enRows = []
  let pagesFetched = 0

  // Páginas en PARALELO (antes eran secuenciales: cada página costaba su
  // ida y vuelta + una pausa de 200-250 ms). Ahora se piden todas a la vez y
  // el orden se conserva al re-insertar cada lote en su posición de página.
  const results = await Promise.allSettled(
    Array.from({ length: maxPages }, (_, page) => Promise.allSettled([
      fetchBrowsePage('es-419', page, pageSize),
      BROWSE_EN_ENABLED ? fetchBrowsePage('en-US', page, pageSize) : null,
    ].filter(Boolean))))

  let stopAfter = maxPages
  for (let page = 0; page < maxPages; page++) {
    const bundle = results[page]
    if (bundle.status !== 'fulfilled') {
      if (page >= minPages && esRows.length > 0) {
        console.warn(`[CR-Notify] Expansión adaptativa detenida en página ${page + 1}: ${bundle.reason?.message || bundle.reason}`)
        stopAfter = page + 1
        break
      }
      if (page >= minPages) { stopAfter = page + 1; break }
      throw bundle.reason
    }
    const pairs = bundle.value
    const esRes = pairs[0]
    const enRes = BROWSE_EN_ENABLED ? pairs[1] : null

    if (esRes.status !== 'fulfilled') {
      if (page >= minPages && esRows.length > 0) {
        console.warn(`[CR-Notify] Expansión adaptativa detenida en página ${page + 1}: ${esRes.reason?.message || esRes.reason}`)
        stopAfter = page + 1
        break
      }
      throw esRes.reason
    }

    const pageEsRows = esRes.value
    esRows.splice(page * pageSize, 0, ...pageEsRows) // orden por página
    pagesFetched++

    if (enRes) {
      if (enRes.status === 'fulfilled') {
        enRows.push(...enRes.value)
      } else {
        console.warn(`[CR-Notify] Browse en-US pág. ${page + 1} falló (${enRes.reason?.message || enRes.reason}); continuando con es-419.`)
      }
    }

    // Si la página vino incompleta, no hay más páginas detrás.
    if (pageEsRows.length < pageSize) {
      stopAfter = Math.min(stopAfter, page + 1)
      break
    }

    // Al cumplir minPages, parar si ya tocamos algún episodio conocido en seenSet.
    if (page + 1 >= minPages) {
      if (!seenSet || seenSet.size === 0) break
      const touchedSeen = pageEsRows.some(row => row?.id && seenSet.has(row.id))
      if (touchedSeen) { stopAfter = Math.min(stopAfter, page + 1); break }
    }
  }

  _stats.lastPagesFetched = pagesFetched

  const esIds = new Set(esRows.map(row => row?.id).filter(Boolean))
  const allRows = [...esRows, ...enRows.filter(row => row?.id && !esIds.has(row.id))]

  let discardedByLocale = 0
  const episodes = [...new Map(allRows.map(normalizeEpisode)
    .filter(i => {
      if (!i.id || !i.series) return false
      if (!ALLOWED_LOCALES.has(i.audioLocale)) {
        discardedByLocale++
        if (DEBUG_LOCALE) console.warn('[CR-Notify] Descartado por locale:', i.id, i.series, i.audioLocale || '(vacío)')
        return false
      }
      return true
    })
    .map(i => [i.id, i])).values()]

  if (DEBUG_LOCALE && discardedByLocale > 0) {
    console.log(`[CR-Notify] ${discardedByLocale} fila(s) descartada(s) por idioma no permitido.`)
  }

  const enTitles = new Map()
  for (const row of enRows) {
    const title = String(row?.series_title || row?.episode_metadata?.series_title || '').trim()
    if (row?.id && title) enTitles.set(row.id, title)
  }
  for (const ep of episodes) {
    const en = enTitles.get(ep.id)
    if (en && en !== ep.series) ep.seriesTitleEn = en
  }

  return episodes
}

// --- Estado de pistas por episodio ---
function loadTrackState() {
  try {
    const state = JSON.parse(readFileSync(TRACKS_PATH, 'utf-8'))
    if (!state || typeof state !== 'object' || Array.isArray(state)) return {}
    return Object.fromEntries(Object.entries(state).filter(([, v]) => v && typeof v === 'object' && !Array.isArray(v)))
  } catch { return {} }
}
function saveTrackState(state) {
  try { writeJsonAtomic(TRACKS_PATH, Object.fromEntries(Object.entries(state).slice(-MAX_TRACKS))) } catch {}
}
function rememberEpisodeTracks(state, episode) {
  const previous = state[episode.id] || {}
  const audioLocales = [...new Set([
    ...(Array.isArray(previous.audioLocales) ? previous.audioLocales : []),
    ...(previous.audioLocale ? [previous.audioLocale] : []),
    ...(episode.audioLocale ? [episode.audioLocale] : []),
  ])]
  const subLocales = [...new Set([...(Array.isArray(previous.subLocales) ? previous.subLocales : []), ...(episode.subLocales || [])])]
  const versionGuids = [...new Set([
    ...(Array.isArray(previous.versionGuids) ? previous.versionGuids : []),
    ...((Array.isArray(episode.versions) ? episode.versions : []).map(v => v?.guid).filter(Boolean)),
  ])]
  delete state[episode.id]
  state[episode.id] = {
    audioLocale: episode.audioLocale || previous.audioLocale || '',
    audioLocales,
    subLocales,
    versionGuids,
  }
}
function getKnownAudioLocales(previous) {
  return new Set([
    ...(Array.isArray(previous?.audioLocales) ? previous.audioLocales : []),
    ...(previous?.audioLocale ? [previous.audioLocale] : []),
  ])
}
function backfillTrackField(state, episodeId, patch) {
  const previous = state[episodeId] || {}
  delete state[episodeId]
  state[episodeId] = {
    audioLocale: previous.audioLocale || '',
    audioLocales: Array.isArray(previous.audioLocales)
      ? previous.audioLocales
      : (previous.audioLocale ? [previous.audioLocale] : []),
    subLocales: Array.isArray(previous.subLocales) ? previous.subLocales : [],
    ...(Array.isArray(previous.versionGuids) ? { versionGuids: previous.versionGuids } : {}),
    ...patch,
  }
}
const SPANISH_AUDIO_LOCALES = new Set(['es-419', 'es-ES'])
function buildVersionEpisode(parent, version) {
  const slugMatch = String(parent.link || '').match(/\/watch\/[^/]+\/(.+)$/)
  const slug = slugMatch ? slugMatch[1] : ''
  return {
    ...parent,
    id: version.guid,
    audioLocale: version.audioLocale,
    versions: [{ guid: version.guid, audioLocale: version.audioLocale, original: Boolean(version.original) }],
    link: `https://www.crunchyroll.com/watch/${version.guid}${slug ? `/${slug}` : ''}`,
  }
}
function numericEpNum(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}
function compareNotifications(left, right) {
  const leftTime = left.episode.airTime || 0
  const rightTime = right.episode.airTime || 0
  if (leftTime > 0 && rightTime > 0 && leftTime !== rightTime) return leftTime - rightTime
  if (left.episode.series === right.episode.series) {
    const leftEp = numericEpNum(left.episode.epNum)
    const rightEp = numericEpNum(right.episode.epNum)
    if (leftEp !== null && rightEp !== null && leftEp !== rightEp) return leftEp - rightEp
  }
  return (right.browseIndex ?? 0) - (left.browseIndex ?? 0)
}

function detectNotifications(current, seen, tracks) {
  const seenIds = new Set(seen)
  const topLevelIds = new Set(current.map(ep => ep.id))
  const emittedVersionGuids = new Set()
  const notifications = []
  let trackUpdates = 0
  let versionUpdates = 0
  let trackStateChanged = false

  for (let browseIndex = 0; browseIndex < current.length; browseIndex++) {
    const episode = current[browseIndex]
    if (!seenIds.has(episode.id)) {
      notifications.push({ type: 'episode', key: `ep:${episode.id}`, episode, browseIndex })
      continue
    }

    const previous = tracks[episode.id]
    if (!previous) {
      rememberEpisodeTracks(tracks, episode)
      trackStateChanged = true
      continue
    }

    if (!Array.isArray(previous.versionGuids)) {
      const initialGuids = [...new Set((Array.isArray(episode.versions) ? episode.versions : []).map(v => v?.guid).filter(Boolean))]
      backfillTrackField(tracks, episode.id, { versionGuids: initialGuids })
      trackStateChanged = true
    } else if (Array.isArray(episode.versions) && episode.versions.length) {
      const previousVersions = new Set(previous.versionGuids)
      for (const ver of episode.versions) {
        if (!ver.guid || ver.guid === episode.id || !ver.audioLocale || !ALLOWED_LOCALES.has(ver.audioLocale)) continue
        if (seenIds.has(ver.guid) || previousVersions.has(ver.guid) || topLevelIds.has(ver.guid) || emittedVersionGuids.has(ver.guid)) continue
        emittedVersionGuids.add(ver.guid)
        notifications.push({
          type: 'episode',
          key: `ver:${episode.id}:${ver.guid}`,
          episode: buildVersionEpisode(episode, ver),
          parentId: episode.id,
          versionGuid: ver.guid,
          browseIndex,
        })
        versionUpdates++
      }
    }

    const previousSubs = new Set(Array.isArray(previous.subLocales) ? previous.subLocales : [])
    const newSubs = (episode.subLocales || []).filter(locale => !previousSubs.has(locale))
    const isSpanishDub = SPANISH_AUDIO_LOCALES.has(episode.audioLocale)
    const addedSubLocales = isSpanishDub ? [] : newSubs
    const knownAudio = getKnownAudioLocales(previous)
    const addedAudioLocale = episode.audioLocale && !knownAudio.has(episode.audioLocale) ? episode.audioLocale : ''

    if (isSpanishDub && newSubs.length && !addedAudioLocale) {
      backfillTrackField(tracks, episode.id, { subLocales: [...new Set([...previousSubs, ...newSubs])] })
      trackStateChanged = true
    }

    if (addedSubLocales.length || addedAudioLocale) {
      notifications.push({
        type: 'tracks',
        // Clave estable por episodio: evita perder deliveredJids si llegan más subtítulos mientras reintenta.
        key: `trk:${episode.id}`,
        episode,
        addedSubLocales,
        addedAudioLocale,
        // Si entre los subtítulos nuevos hay español, AutoDL lo descarga:
        // un episodio ya visto que nunca se bajó (p. ej. salió solo con subs
        // en inglés) se encola cuando le llegan los subs en español.
        spanishSubsAdded: addedSubLocales.some(l => String(l).toLowerCase().startsWith('es-')),
        browseIndex,
      })
      trackUpdates++
    }
  }

  return {
    notifications: notifications.sort(compareNotifications),
    trackUpdates,
    versionUpdates,
    trackStateChanged,
  }
}

async function fetchNewEpisodes(deep = false) {
  const seen = loadSeen()
  const seenSet = new Set(seen)
  const minPages = deep ? DEEP_SCAN_PAGES : getPageCount()
  const maxPages = Math.max(minPages, DEEP_SCAN_PAGES)

  let valid
  try {
    if (deep) console.log(`[CR-Notify] Deep scan: revisando ${minPages} páginas...`)
    valid = await fetchBrowseEpisodes(minPages, { maxPages, seenSet })
  } catch (err) {
    console.error(`[CR-Notify] API browse no disponible: ${err.message}`)
    throw err
  }

  if (!valid.length) return []

  const tracks = loadTrackState()

  if (seen.length === 0) {
    const chronological = [...valid].reverse()
    const seedIds = []
    const baseline = {}
    for (const ep of chronological) {
      seedIds.push(ep.id)
      for (const ver of ep.versions || []) {
        if (ver?.guid && ver.audioLocale && ALLOWED_LOCALES.has(ver.audioLocale)) seedIds.push(ver.guid)
      }
      rememberEpisodeTracks(baseline, ep)
    }
    saveSeen(seedIds)
    saveTrackState(baseline)
    console.log(`[CR-Notify] Caché inicial sembrado con ${valid.length} episodios (${seedIds.length} IDs).`)
    return []
  }

  const { notifications, trackUpdates, versionUpdates, trackStateChanged } = detectNotifications(valid, seen, tracks)
  if (trackStateChanged) saveTrackState(tracks)
  _stats.lastNewCount = notifications.filter(n => n.type === 'episode').length
  _stats.lastTrackCount = trackUpdates
  console.log(`[CR-Notify] Revisión (${_stats.lastPagesFetched} pág.): ${valid.length} válidos | ${_stats.lastNewCount} nuevos (${versionUpdates} versión) | ${trackUpdates} pista(s) | ${seen.length} registrados.`)
  await enrichWithSeriesTitles(notifications.map(n => n.episode))
  return notifications
}

function markSeen(id) {
  if (!id) return
  const seen = loadSeen()
  if (!seen.includes(id)) saveSeen([...seen, id])
}
function markTracksSeen(episode) {
  if (!episode?.id) return
  const tracks = loadTrackState()
  rememberEpisodeTracks(tracks, episode)
  saveTrackState(tracks)
}
function markVersionGuidSeen(parentId, guid) {
  const tracks = loadTrackState()
  const prev = tracks[parentId] || {}
  backfillTrackField(tracks, parentId, {
    versionGuids: [...new Set([...(Array.isArray(prev.versionGuids) ? prev.versionGuids : []), guid])],
  })
  saveTrackState(tracks)
}
function commitNotificationState(notification) {
  markSeen(notification.episode.id)
  if (notification.parentId && notification.versionGuid) {
    markVersionGuidSeen(notification.parentId, notification.versionGuid)
  }
  if (notification.type === 'tracks') {
    const tracks = loadTrackState()
    const previous = tracks[notification.episode.id] || {}
    const audioLocales = [...new Set([
      ...(Array.isArray(previous.audioLocales) ? previous.audioLocales : []),
      ...(previous.audioLocale ? [previous.audioLocale] : []),
      ...(notification.addedAudioLocale ? [notification.addedAudioLocale] : []),
    ])]
    const subLocales = [...new Set([
      ...(Array.isArray(previous.subLocales) ? previous.subLocales : []),
      ...(notification.addedSubLocales || []),
    ])]
    backfillTrackField(tracks, notification.episode.id, {
      audioLocale: notification.addedAudioLocale || previous.audioLocale || notification.episode.audioLocale || '',
      audioLocales,
      subLocales,
    })
    saveTrackState(tracks)
    return
  }
  markTracksSeen(notification.episode)
}

async function getLatestEpisodes(limit = 10) {
  const episodes = await fetchBrowseEpisodes()
  const sliced = episodes.slice(0, limit)
  // El título ya viene del browse; el enriquecimiento MAL es opcional y en
  // serie (no bloquea el envío con 10 títulos si CR_MAL_NOTIFY=0).
  if (cfgNotifyEnrich()) await enrichWithSeriesTitles(sliced)
  return sliced
}

function cfgNotifyEnrich() {
  const raw = process.env.CR_MAL_NOTIFY
  if (raw === undefined || raw === '') return true
  return !/^(0|false|off|no)$/i.test(String(raw).trim())
}

const ES_ERROR_CONEXION_CR = /connection closed|stream errored|timed out|econnreset|econnrefused|socket hang up|precondition required|connection lost|websocket.*closed|not connected/i
const CR_SEND_RETRIES_MS = [0, 8_000, 20_000]

function socketSirve(sock) {
  if (!sock || typeof sock.sendMessage !== 'function') return false
  const ws = sock.ws
  if (ws) {
    if (typeof ws.isOpen === 'boolean') return ws.isOpen
    if (typeof ws.readyState === 'number') return ws.readyState === 1
  }
  return true
}

function getConn(preferred = null) {
  for (const candidate of [global.conn, global.crConn, preferred, storedConn]) {
    if (socketSirve(candidate)) return candidate
  }
  return null
}

async function enviarMensajeCR(preferredConn, jid, content, opts = {}) {
  let lastError = null
  for (let i = 0; i < CR_SEND_RETRIES_MS.length; i++) {
    if (i > 0) await delay(CR_SEND_RETRIES_MS[i])
    const live = getConn(preferredConn)
    if (!live) {
      lastError = new Error('Connection Closed')
      continue
    }
    try {
      return await live.sendMessage(jid, content, opts)
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err))
      if (!ES_ERROR_CONEXION_CR.test(lastError.message)) throw lastError
    }
  }
  throw lastError || new Error('Connection Closed')
}

async function sendItem(conn, jid, ep, quoted = null, preCaption = null) {
  const caption = preCaption || formatCaption(ep)
  const opts = quoted ? { quoted } : {}
  if (ep.image) {
    try {
      await enviarMensajeCR(conn, jid, { image: { url: ep.image }, caption }, opts)
      return
    } catch (err) {
      if (ES_ERROR_CONEXION_CR.test(err?.message || '')) throw err
      await delay(500)
    }
  }
  await enviarMensajeCR(conn, jid, { text: caption }, opts)
}

let cronTimer = null
let healthTimer = null
let storedConn = null
let cronRunning = false
let cronGen = 0

function loadPending() {
  try {
    const raw = JSON.parse(readFileSync(PENDING_PATH, 'utf-8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const entries = Object.entries(raw).filter(([, entry]) => entry && typeof entry === 'object' && !Array.isArray(entry))
    return Object.fromEntries(entries.slice(-MAX_PENDING_ENTRIES))
  } catch { return {} }
}
function savePending(pending) {
  try { writeJsonAtomic(PENDING_PATH, Object.fromEntries(Object.entries(pending).slice(-MAX_PENDING_ENTRIES))) } catch {}
}

async function checkAndSend(conn, manual = false) {
  const activeConn = getConn(conn)
  if (cronRunning) {
    if (manual) console.log('[CR-Notify] Revisión manual omitida: ya hay una revisión en curso.')
    return { sent: 0, total: 0, skipped: 'running' }
  }
  const initialJids = loadCfg().targetJids || []
  let autoDlEnabled = false
  try { autoDlEnabled = globalThis.__crAutoDlIsEnabled?.() === true } catch {}

  if (!activeConn && initialJids.length > 0) {
    if (manual) console.log('[CR-Notify] Revisión manual omitida: WhatsApp aún no está listo.')
    return { sent: 0, total: 0, skipped: 'disconnected' }
  }
  if (!initialJids.length && !autoDlEnabled) {
    if (manual) console.log('[CR-Notify] Revisión manual omitida: no hay destinos configurados.')
    return { sent: 0, total: 0, skipped: 'no_targets' }
  }

  console.log(`[CR-Notify] Revisión ${manual ? 'manual' : 'programada'} iniciada | Destinos: ${initialJids.length}`)
  cronRunning = true
  const cycleStartedAt = Date.now()
  _stats.lastCheckAt = cycleStartedAt
  const deep = manual || (cycleStartedAt - (_stats.lastDeepScanAt || 0) >= DEEP_SCAN_INTERVAL_MS)

  try {
    return await withGlobalLock(async () => {
      const notifications = await fetchNewEpisodes(deep)
      if (deep) _stats.lastDeepScanAt = cycleStartedAt
      const detectMs = Date.now() - cycleStartedAt
      _stats.lastSuccessAt = Date.now()
      _stats.lastError = null
      _stats.lastErrorAt = 0
      _stats.consecutiveErrors = 0
      _stats.consecutiveRateLimits = 0

      // Se guarda si AutoDL aceptó cada episodio: en modo solo-AutoDL solo se
      // marca visto lo aceptado (o ya gestionado); lo rechazado por cola llena
      // queda sin marcar para reintentarlo cuando haya hueco.
      const autoDlAccepted = new Map()
      if (typeof globalThis.__crAutoDlEnqueue === 'function') {
        for (const notification of notifications) {
          // Además de episodios nuevos, se encolan los avisos de pistas con
          // subtítulos en español nuevos: un episodio ya visto que nunca se
          // descargó se baja cuando le llegan los subs.
          const isSpanishSubs = notification.type === 'tracks' && notification.spanishSubsAdded === true
          if (notification.type !== 'episode' && !isSpanishSubs) continue
          try { autoDlAccepted.set(notification.key, globalThis.__crAutoDlEnqueue(notification) === true) }
          catch (err) { console.error(`[CR-Notify] Hook AutoDL: ${err?.message || err}`); autoDlAccepted.set(notification.key, false) }
        }
      }

      if (!notifications.length) {
        _stats.lastCycleMs = detectMs
        console.log(`[CR-Notify] Revisión sin novedades en ${detectMs}ms.`)
        return { sent: 0, total: 0, skipped: null, detectMs, totalMs: detectMs }
      }

      // Modo solo-AutoDL: marcar como vistos para no re-encolar cada 10 segundos.
      // Excepción: si AutoDL rechazó el episodio con la cola llena (50), queda
      // sin marcar para que el siguiente ciclo lo reintente cuando se libere un lugar;
      // si se marcara visto, ese episodio se perdería (solo se recuperaría con /cr -test).
      if (!initialJids.length) {
        let queueFull = false
        try {
          const q = JSON.parse(readFileSync(join(TMP_DIR, 'crunchyroll-autodl.json'), 'utf-8'))
          queueFull = Array.isArray(q) && q.length >= 50 // MAX_QUEUE en Crunchy-automatic.js
        } catch {}
        for (const notification of notifications) {
          // Si la cola está llena, tampoco se confirman los subs en español:
          // así el aviso vuelve a dispararse cuando se libere un hueco.
          const isSpanishSubs = notification.type === 'tracks' && notification.spanishSubsAdded === true
          if ((notification.type === 'episode' || isSpanishSubs) && autoDlAccepted.get(notification.key) === false && queueFull) continue
          commitNotificationState(notification)
        }
        _stats.lastCycleMs = detectMs
        return { sent: 0, total: notifications.length, skipped: 'no_targets', detectMs, totalMs: detectMs }
      }

      const pending = loadPending()
      let sent = 0
      let partial = 0
      for (let notifIndex = 0; notifIndex < notifications.length; notifIndex++) {
        const notification = notifications[notifIndex]
        const currentJids = loadCfg().targetJids || []
        if (!currentJids.length) break

        const ep = notification.episode
        const caption = formatCaption(ep, notification)
        const existingPending = pending[notification.key] || {
          deliveredJids: [], attempts: 0, firstFailedAt: 0, lastAttemptAt: 0,
        }
        if (Number(existingPending.nextAttemptAt) > Date.now()) {
          partial++
          continue
        }
        const deliveredSet = new Set(Array.isArray(existingPending.deliveredJids) ? existingPending.deliveredJids : [])
        const remainingJids = currentJids.filter(jid => !deliveredSet.has(jid))

        for (let i = 0; i < remainingJids.length; i++) {
          const jid = remainingJids[i]
          try {
            await sendItem(activeConn, jid, ep, null, caption)
            deliveredSet.add(jid)
            if (i < remainingJids.length - 1) {
              pending[notification.key] = {
                deliveredJids: [...deliveredSet],
                attempts: existingPending.attempts || 0,
                firstFailedAt: existingPending.firstFailedAt || Date.now(),
                lastAttemptAt: Date.now(),
              }
              savePending(pending)
              if (SEND_JID_DELAY_MS > 0) await delay(SEND_JID_DELAY_MS)
            }
          } catch (err) {
            console.error(`[CR-Notify] Error enviando ${ep.id} a ${jid}: ${err.message}`)
          }
        }

        const failedJids = currentJids.filter(jid => !deliveredSet.has(jid))
        if (failedJids.length === 0) {
          commitNotificationState(notification)
          if (pending[notification.key]) {
            delete pending[notification.key]
            savePending(pending)
          }
          sent++
        } else {
          const anyDelivered = currentJids.some(jid => deliveredSet.has(jid))
          const attempts = (existingPending.attempts || 0) + 1
          const maxAttempts = anyDelivered ? MAX_DELIVERY_ATTEMPTS : MAX_ALL_FAILED_ATTEMPTS
          const nextAttemptAt = attempts >= maxAttempts ? Date.now() + 5 * 60_000 : undefined
          if (nextAttemptAt) {
            console.warn(`[CR-Notify] ${ep.id} sigue pendiente tras ${attempts} intentos; próximo reintento en 5 min para: ${failedJids.join(', ')}`)
          }
          pending[notification.key] = {
            deliveredJids: [...deliveredSet],
            attempts,
            firstFailedAt: existingPending.firstFailedAt || Date.now(),
            lastAttemptAt: Date.now(),
            ...(nextAttemptAt ? { nextAttemptAt } : {}),
          }
          savePending(pending)
          partial++
        }
        if (SEND_DELAY_MS > 0 && notifIndex < notifications.length - 1) await delay(SEND_DELAY_MS)
      }

      const totalMs = Date.now() - cycleStartedAt
      _stats.lastCycleMs = totalMs
      console.log(`[CR-Notify] ${sent}/${notifications.length} notificación(es) completadas en ${totalMs}ms (detección: ${detectMs}ms)${partial ? ` (${partial} con reintento pendiente)` : ''}.`)
      return { sent, total: notifications.length, partial, skipped: null, detectMs, totalMs }
    })
  } finally {
    cronRunning = false
  }
}

function stopCron() {
  cronGen++
  if (cronTimer) { clearTimeout(cronTimer); cronTimer = null }
}

function formatIntervalMs(ms) {
  return ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${+(ms / 60_000).toFixed(2)} min`
}

const MIN_CRON_INTERVAL_MINUTES = 10 / 60

function getCronIntervalMs() {
  const cfg = loadCfg()
  const rawMinutes = process.env.CR_MINUTES || cfg.minutes || MIN_CRON_INTERVAL_MINUTES
  const parsedMinutes = Number(rawMinutes)
  const minutes = Number.isFinite(parsedMinutes) && parsedMinutes > 0
    ? Math.max(MIN_CRON_INTERVAL_MINUTES, parsedMinutes)
    : MIN_CRON_INTERVAL_MINUTES
  return minutes * 60_000
}

function nextCronWaitMs({ intervalMs, startedAt, skippedReason, rateLimited, consecutiveRateLimits }) {
  let nextWaitMs = skippedReason === 'disconnected'
    ? Math.min(intervalMs, 15_000)
    : Math.max(1_000, intervalMs - (Date.now() - startedAt))
  if (rateLimited) {
    const backoffMs = Math.min(10 * 60_000, 60_000 * 2 ** Math.min((consecutiveRateLimits || 1) - 1, 3))
    const cooldownMs = Math.max(0, _rateLimitUntil - Date.now())
    nextWaitMs = Math.max(nextWaitMs, backoffMs, cooldownMs)
  }
  return nextWaitMs
}

function startHealthCheck() {
  if (healthTimer) return
  healthTimer = setInterval(async () => {
    try {
      await crFetch('/content/v2/discover/browse', { count: '1', type: 'episode', locale: 'es-419' }, CR_BETA, BROWSE_TIMEOUT_MS)
    } catch (err) {
      if (err?.status === 429) return
      console.log(`[CR-Notify] Health-check detectó sesión caducada (${err.message}). Renovando credenciales...`)
      _credCache.exp = 0
      _cookiesExp = 0
      try {
        await refreshCredentials(true)
        await preLogin(true)
      } catch (e) {
        console.error('[CR-Notify] Refresh en health-check falló:', e.message)
      }
    }
  }, HEALTH_INTERVAL_MS)
  healthTimer.unref?.()
}
function stopHealthCheck() {
  if (healthTimer) { clearInterval(healthTimer); healthTimer = null }
}

function startCron(conn) {
  if (conn) {
    storedConn = conn
    global.crConn = conn
  }
  stopCron()
  const gen = cronGen

  const cfg = loadCfg()
  if (cfg.cronDisabled) {
    console.log('[CR-Notify] Cron deshabilitado por configuración (usa .crstart para reactivar).')
    return
  }

  const intervalMs = getCronIntervalMs()
  const schedule = (waitMs) => {
    if (gen !== cronGen) return
    const timer = setTimeout(async () => {
      if (gen !== cronGen) return
      const startedAt = Date.now()
      let rateLimited = false
      let skippedReason = null
      try {
        const result = await checkAndSend(getConn(), false)
        skippedReason = result?.skipped || null
      } catch (err) {
        rateLimited = err?.status === 429 || /HTTP 429|rate-limit/i.test(err?.message || '')
        _stats.lastError = err.message
        _stats.lastErrorAt = Date.now()
        _stats.consecutiveErrors++
        if (rateLimited) _stats.consecutiveRateLimits++
        console.error('[CR-Notify] Cron:', err.message)
      }
      if (gen !== cronGen) return
      const nextWaitMs = nextCronWaitMs({
        intervalMs,
        startedAt,
        skippedReason,
        rateLimited,
        consecutiveRateLimits: _stats.consecutiveRateLimits,
      })
      if (rateLimited) {
        console.warn(`[CR-Notify] Rate limit (429); pausando ${Math.round(nextWaitMs / 1000)}s antes de reintentar.`)
      }
      schedule(nextWaitMs)
    }, waitMs)
    cronTimer = timer
    timer.unref?.()
  }
  schedule(intervalMs)

  const jids = cfg.targetJids || []
  console.log(`[CR-Notify] Cron activo → cada ${formatIntervalMs(intervalMs)} | ${jids.length} grupo(s) configurado(s)`)
}

let handler = async (m, { conn, command, args, isOwner, isAdmin }) => {
  if (conn) {
    storedConn = conn
    global.crConn = conn
  }
  if (!cronTimer) {
    const cfg0 = loadCfg()
    if (!cfg0.cronDisabled) startCron(conn)
  }
  const canManageGroup = isOwner || isAdmin

  if (command === 'crlogin') {
    if (!isOwner) return conn.sendMessage(m.chat, { text: '⛔ Solo el dueño.' }, { quoted: m })
    if (m.isGroup) {
      return conn.sendMessage(m.chat, { text: '⛔ Por seguridad, usa *.crlogin* solo por privado.' }, { quoted: m })
    }
    const firstArg = args[0] || ''
    const restArgs = args.slice(1).join(' ')
    const etpRtCandidate = extractEtpRtToken(args.join(' '))
    if (!etpRtCandidate && (!firstArg || !restArgs)) {
      return conn.sendMessage(m.chat, {
        text: '💡 Uso:\n• *.crlogin <etp_rt>* _(cookie `etp_rt` del navegador, recomendado)_\n• *.crlogin email contraseña*',
      }, { quoted: m })
    }
    await conn.sendMessage(m.chat, { text: '🔐 Conectando con Crunchyroll...' }, { quoted: m })
    try {
      await loginWithAccount(etpRtCandidate || firstArg, etpRtCandidate ? '' : restArgs)
      const cfg = loadCfg()
      cfg.cronDisabled = false
      saveCfg(cfg)
      startHealthCheck()
      startCron(conn)
      return conn.sendMessage(m.chat, {
        text: `✅ *Login exitoso*\n👤 Cuenta real activa (${cfg.authGrantMode === 'etp_rt_cookie' ? 'token etp_rt' : 'credenciales'})\n🎯 Grupos: ${cfg.targetJids.length}\n🔄 Monitor cada ${formatIntervalMs(getCronIntervalMs())}\n🔁 Refresh automático habilitado`,
      }, { quoted: m })
    } catch (e) { return conn.sendMessage(m.chat, { text: `❌ *Auth fallida*\n${e.message}` }, { quoted: m }) }
  }

  if (command === 'crlogout') {
    if (!isOwner) return conn.sendMessage(m.chat, { text: '⛔ Solo el dueño.' }, { quoted: m })
    const cfg = loadCfg()
    delete cfg.accessToken; delete cfg.refreshToken; delete cfg.tokenExp
    delete cfg.accountId; delete cfg.loggedIn; delete cfg.authGrantMode
    saveCfg(cfg)
    _token = null; _tokenExp = 0; _tokenPromise = null
    return conn.sendMessage(m.chat, {
      text: `🔒 Sesión cerrada. Grupos conservados (${cfg.targetJids.length}).\nEl cron continúa en modo anónimo.`,
    }, { quoted: m })
  }

  if (command === 'crset') {
    if (!canManageGroup) return conn.sendMessage(m.chat, { text: '⛔ Solo administradores del grupo o el dueño.' }, { quoted: m })
    const cfg = loadCfg()
    if (cfg.targetJids.includes(m.chat)) {
      return conn.sendMessage(m.chat, { text: `ℹ️ Este chat ya está en la lista.\n📋 Grupos: *${cfg.targetJids.length}*` }, { quoted: m })
    }
    cfg.targetJids.push(m.chat)
    saveCfg(cfg)
    return conn.sendMessage(m.chat, {
      text: `✅ *Grupo añadido al notificador*\n\`${m.chat}\`\n\n📋 Total grupos: *${cfg.targetJids.length}*`,
    }, { quoted: m })
  }

  if (command === 'crrem') {
    if (!canManageGroup) return conn.sendMessage(m.chat, { text: '⛔ Solo administradores del grupo o el dueño.' }, { quoted: m })
    const cfg = loadCfg()
    const before = cfg.targetJids.length
    cfg.targetJids = cfg.targetJids.filter(j => j !== m.chat)
    saveCfg(cfg)
    return conn.sendMessage(m.chat, {
      text: before !== cfg.targetJids.length
        ? `🗑️ *Grupo eliminado del notificador*\n\`${m.chat}\`\n📋 Quedan: *${cfg.targetJids.length}*`
        : `⚠️ Este chat no estaba en la lista.`,
    }, { quoted: m })
  }

  if (command === 'crstatus') {
    const cfg = loadCfg()
    const mins = formatIntervalMs(getCronIntervalMs())
    const seen = loadSeen()
    const exp = cfg.tokenExp ? new Date(cfg.tokenExp).toLocaleTimeString('es-MX', { timeZone: 'America/Mexico_City' }) : '—'
    const gruposList = cfg.targetJids.length
      ? cfg.targetJids.map((j, i) => `  ${i + 1}. \`${j}\``).join('\n')
      : '  _Ninguno — usa .crset_'
    const authRotated = _credCache.source !== 'fallback' ? `✅ ${_credCache.source}` : '✅ v3.81.0 integrada'
    const lastOk = _stats.lastSuccessAt
      ? `${new Date(_stats.lastSuccessAt).toLocaleTimeString('es-MX', { timeZone: 'America/Mexico_City' })}${_stats.lastCycleMs ? ` (${_stats.lastCycleMs}ms, ${_stats.lastPagesFetched || 0} pág.)` : ''}`
      : '—'
    const lastDeep = _stats.lastDeepScanAt
      ? new Date(_stats.lastDeepScanAt).toLocaleTimeString('es-MX', { timeZone: 'America/Mexico_City' })
      : '—'
    const lastErrorLine = _stats.lastError
      ? `⚠️ Último error: *${_stats.lastError}* (${_stats.lastErrorAt ? new Date(_stats.lastErrorAt).toLocaleTimeString('es-MX', { timeZone: 'America/Mexico_City' }) : '—'})\n`
      : ''
    const cooldownSec = Math.max(0, Math.ceil((_rateLimitUntil - Date.now()) / 1000))
    const rateLimitLine = cooldownSec > 0 ? `🚦 Pausa 429 activa: *${cooldownSec}s*\n` : ''
    const trackCount = Object.keys(loadTrackState()).length
    const pendingCount = Object.keys(loadPending()).length
    let autoDlLine = ''
    try {
      const queueRaw = readFileSync(join(TMP_DIR, 'crunchyroll-autodl.json'), 'utf-8')
      const queueData = JSON.parse(queueRaw)
      const queueCount = Array.isArray(queueData) ? queueData.length : 0
      autoDlLine = `📥 Auto-descarga: *${cfg.autoDl === false ? 'OFF ⏸️' : 'ON ✅'}* (cola: ${queueCount}, grupos: ${(cfg.autoDlJids || []).length})\n`
    } catch { autoDlLine = `📥 Auto-descarga: *${cfg.autoDl === false ? 'OFF ⏸️' : 'ON ✅'}* (cola: 0, grupos: ${(cfg.autoDlJids || []).length})\n` }
    return conn.sendMessage(m.chat, {
      text: `📊 *CR-Notify Status*\n\n` +
            `🔑 Modo: *${cfg.loggedIn ? '👤 Cuenta real ✅' : '👻 Anónimo'}*\n` +
            `⏳ Token expira: *${exp}*\n` +
            `🔁 Refresh token: *${cfg.refreshToken ? 'Sí ✅' : 'No ❌'}*\n` +
            `⏱ Cron: cada *${mins}*\n` +
            `🔄 Cron activo: *${cronTimer ? 'Sí ✅' : (cfg.cronDisabled ? 'Detenido ⏸️' : 'No ❌')}*\n` +
            autoDlLine +
            `🕒 Última revisión OK: *${lastOk}*\n` +
            `🔍 Último deep scan: *${lastDeep}*\n` +
            rateLimitLine +
            lastErrorLine +
            `💾 IDs caché: *${seen.length}*\n` +
            `🈯 Episodios con pistas: *${trackCount}/${MAX_TRACKS}*\n` +
            `📨 Reintentos pendientes: *${pendingCount}*\n` +
            `🔐 Basic Auth (login): *${authRotated}*\n` +
            `🔐 Credenciales anón.: *${_credCache.source}* (exp ${_credCache.exp ? new Date(_credCache.exp).toLocaleTimeString('es-MX', { timeZone: 'America/Mexico_City' }) : '—'})\n` +
            `⚡ Delays: JID ${SEND_JID_DELAY_MS}ms / Ep ${SEND_DELAY_MS}ms\n` +
            `⚠️ Último aviso fuente: *${_credCache.lastError || 'Ninguno'}*\n\n` +
            `🎯 *Grupos configurados (${cfg.targetJids.length}):*\n${gruposList}`,
    }, { quoted: m })
  }

  if (command === 'crstop') {
    if (!isOwner) return conn.sendMessage(m.chat, { text: '⛔ Solo el dueño.' }, { quoted: m })
    const cfg = loadCfg()
    cfg.cronDisabled = true
    saveCfg(cfg)
    stopCron()
    stopHealthCheck()
    return conn.sendMessage(m.chat, { text: '🛑 Cron detenido (persistente). Usa *.crstart* para reanudar.' }, { quoted: m })
  }

  if (command === 'crstart') {
    if (!isOwner) return conn.sendMessage(m.chat, { text: '⛔ Solo el dueño.' }, { quoted: m })
    const cfg = loadCfg()
    cfg.cronDisabled = false
    saveCfg(cfg)
    startHealthCheck()
    startCron(conn)
    return conn.sendMessage(m.chat, { text: '▶️ Cron reiniciado.' }, { quoted: m })
  }

  if (command === 'crlist') {
    if (!isOwner) return conn.sendMessage(m.chat, { text: '⛔ Solo el dueño.' }, { quoted: m })
    let limit = 1
    if (args[0] !== undefined) {
      const parsed = Number(args[0])
      if (!Number.isFinite(parsed) || parsed < 1 || !Number.isInteger(parsed)) {
        return conn.sendMessage(m.chat, { text: '💡 Uso: *.crlist <número>* (1-50)\nEj: *.crlist 4*' }, { quoted: m })
      }
      limit = Math.min(50, parsed)
    }
    await conn.sendMessage(m.chat, { text: limit === 1 ? '🔍 Obteniendo el último lanzamiento...' : `🔍 Obteniendo los ${limit} lanzamientos más recientes...` }, { quoted: m })
    try {
      await withGlobalLock(async () => {
        const episodes = await getLatestEpisodes(limit)
        if (!episodes.length) {
          await conn.sendMessage(m.chat, { text: '📭 No se encontraron episodios recientes.' }, { quoted: m })
          return
        }
        for (const ep of episodes) {
          const caption = formatCaption(ep)
          await sendItem(conn, m.chat, ep, m, caption)
          if (SEND_DELAY_MS > 0) await delay(SEND_DELAY_MS)
        }
      })
    } catch (err) {
      await conn.sendMessage(m.chat, { text: `❌ Error: ${err.message}` }, { quoted: m })
    }
    return
  }

  if (command === 'crnotify') {
    if (!isOwner) return conn.sendMessage(m.chat, { text: '⛔ Solo el dueño.' }, { quoted: m })

    const rawLimit = args[0]
    let limit = 1
    if (rawLimit !== undefined) {
      const parsed = Number(rawLimit)
      if (!Number.isFinite(parsed) || parsed < 1 || !Number.isInteger(parsed)) {
        return conn.sendMessage(m.chat, { text: '💡 Uso: *.crnotify <número>* (1-50)\nEj: *.crnotify 4*' }, { quoted: m })
      }
      limit = Math.min(50, parsed)
    }

    const cfg = loadCfg()
    const jids = cfg.targetJids.length ? cfg.targetJids : [m.chat]
    await conn.sendMessage(m.chat, { text: `🔍 Enviando los ${limit} estreno(s) más reciente(s) a ${jids.length} grupo(s)...` }, { quoted: m })
    try {
      await withGlobalLock(async () => {
        const t0 = Date.now()
        const episodes = await getLatestEpisodes(limit)
        if (!episodes.length) {
          await conn.sendMessage(m.chat, { text: '📭 No se encontraron episodios.' }, { quoted: m })
          return
        }
        for (const ep of episodes) {
          const caption = formatCaption(ep)
          for (const jid of jids) {
            try {
              await sendItem(conn, jid, ep, null, caption)
              if (SEND_JID_DELAY_MS > 0) await delay(SEND_JID_DELAY_MS)
            } catch (err) {
              console.error(`[CR-Notify] Error enviando a ${jid}: ${err.message}`)
            }
          }
          if (SEND_DELAY_MS > 0) await delay(SEND_DELAY_MS)
        }
        await conn.sendMessage(m.chat, { text: `✅ Enviados ${episodes.length} ep(s) en ${((Date.now() - t0) / 1000).toFixed(1)}s` }, { quoted: m })
      })
    } catch (err) {
      await conn.sendMessage(m.chat, { text: `❌ Error: ${err.message}` }, { quoted: m })
    }
    return
  }

  if (command === 'crdiag') {
    if (!isOwner) return conn.sendMessage(m.chat, { text: '⛔ Solo el dueño.' }, { quoted: m })
    await conn.sendMessage(m.chat, { text: '🩺 Diagnosticando credenciales...' }, { quoted: m })
    const lines = []
    try {
      await refreshCredentials(true)
      lines.push(`📡 Fuente activa: *${_credCache.source}*`)
      lines.push(`🕒 Expira: *${_credCache.exp ? new Date(_credCache.exp).toLocaleString('es-MX') : '—'}*`)
      if (_credCache.lastError) lines.push(`⚠️ Último aviso de fuente: _${_credCache.lastError}_`)
      lines.push(`🔑 Basic Anon (primeros 20): \`${BASIC_ANON.slice(0, 20)}...\``)
      lines.push(`🔐 Basic Auth (login): *${_credCache.source === 'fallback' ? 'integrada v3.81.0 ✅' : 'rotada ✅'}*`)
      lines.push(`👤 User-Agent: \`${CR_UA.slice(0, 44)}...\``)
      lines.push(`🔒 HTTP/TLS: *${(await getImpitClient()) ? 'impit (Chrome)' : 'fetch nativo'}*`)
      lines.push(`🌐 Browse en-US: *${BROWSE_EN_ENABLED ? 'ON ✅' : 'OFF'}*`)
      lines.push(`🆔 Device ID: \`${DEVICE_ID}\``)
      lines.push(`🆔 ETP-Anon ID: \`${ANON_ETP_ID.slice(0, 8)}...\``)
      lines.push(`🍪 Cookies: ${_cookies ? '✅' : '❌'} (TTL ${_cookiesExp ? new Date(_cookiesExp).toLocaleTimeString('es-MX') : '—'})`)
      const cooldownSec = Math.max(0, Math.ceil((_rateLimitUntil - Date.now()) / 1000))
      if (cooldownSec > 0) lines.push(`🚦 Pausa 429 activa: *${cooldownSec}s*`)
      lines.push(`⚡ Delays: JID ${SEND_JID_DELAY_MS}ms / Ep ${SEND_DELAY_MS}ms / Browse ${BROWSE_TIMEOUT_MS}ms`)
      try {
        const token = await getAnonToken()
        lines.push(`✅ Auth anónima: *OK* (token: \`${token.slice(0, 15)}...\`)`)
      } catch (authErr) {
        lines.push(`❌ Auth anónima: *FALLÓ* → ${authErr.message}`)
      }
      try {
        const eps = await fetchBrowseEpisodes(1)
        lines.push(`📚 API Browse: *OK* (${eps.length} episodios aceptados)`)
      } catch (browseErr) {
        lines.push(`❌ API Browse: *FALLÓ* → ${browseErr.message}`)
      }
    } catch (e) {
      lines.push(`❌ Error general: ${e.message}`)
    }
    return conn.sendMessage(m.chat, { text: `🩺 *CR-Notify Diagnóstico*\n\n${lines.join('\n')}` }, { quoted: m })
  }

  if (command === 'crcheck') {
    if (!isOwner) return conn.sendMessage(m.chat, { text: '⛔ Solo el dueño.' }, { quoted: m })
    await conn.sendMessage(m.chat, { text: '🔍 Revisión manual en curso...' }, { quoted: m })
    try {
      const result = await checkAndSend(conn, true)
      if (result.skipped === 'running') return conn.sendMessage(m.chat, { text: '⏳ Ya hay una revisión en curso. Intenta de nuevo en unos segundos.' }, { quoted: m })
      if (result.skipped === 'disconnected') return conn.sendMessage(m.chat, { text: '⚠️ WhatsApp aún no está listo.' }, { quoted: m })
      if (result.skipped === 'no_targets') return conn.sendMessage(m.chat, { text: '⚠️ No hay destinos configurados. Usa .crset en el grupo.' }, { quoted: m })
      const timing = Number.isFinite(result.totalMs) ? ` (${result.totalMs}ms)` : ''
      if (!result.total) return conn.sendMessage(m.chat, { text: `✅ Revisión completada${timing}: no hay episodios ni pistas nuevas.` }, { quoted: m })
      return conn.sendMessage(m.chat, { text: `✅ Revisión completada${timing}: *${result.sent}/${result.total}* notificación(es) enviadas${result.partial ? ` (${result.partial} en reintento pendiente)` : ''}.` }, { quoted: m })
    } catch (err) {
      return conn.sendMessage(m.chat, { text: `❌ Error en la revisión: ${err.message}` }, { quoted: m })
    }
  }

  if (command === 'crinterval') {
    if (!isOwner) return conn.sendMessage(m.chat, { text: '⛔ Solo el dueño.' }, { quoted: m })
    const raw = args[0]
    if (raw === undefined) {
      return conn.sendMessage(m.chat, { text: `💡 Uso: *.crinterval <tiempo>*\nEj: *.crinterval 10s* o *.crinterval 5*\n⏱ Intervalo actual: cada *${formatIntervalMs(getCronIntervalMs())}*` }, { quoted: m })
    }
    const value = String(raw).trim().toLowerCase()
    const match = value.match(/^(\d+(?:\.\d+)?)(s|m)?$/)
    let minutes = NaN
    if (match) {
      const n = Number(match[1])
      minutes = match[2] === 's' ? n / 60 : n
    }
    if (!match || !Number.isFinite(minutes) || minutes < MIN_CRON_INTERVAL_MINUTES || minutes > 60) {
      return conn.sendMessage(m.chat, { text: '⛔ Intervalo no válido. Usa entre 10s y 60 min.\nEj: *.crinterval 10s* o *.crinterval 5*' }, { quoted: m })
    }
    const cfg = loadCfg()
    cfg.minutes = minutes
    saveCfg(cfg)
    if (!cfg.cronDisabled) startCron(conn)
    const envNote = process.env.CR_MINUTES
      ? '\n⚠️ CR_MINUTES está fijado en el entorno; ese valor manda sobre este ajuste.'
      : ''
    return conn.sendMessage(m.chat, { text: `✅ Intervalo actualizado: cada *${formatIntervalMs(minutes * 60_000)}*.${minutes < 5 ? '\n⚠️ Intervalos cortos pueden activar límites (429) de Crunchyroll.' : ''}${envNote}` }, { quoted: m })
  }
}

handler.help = ['crlogin <etp_rt|email pass>', 'crlogout', 'crset', 'crrem', 'crstatus', 'crlist [n]', 'crnotify <n>', 'crstop', 'crstart', 'crdiag', 'crcheck', 'crinterval <10s|5>']
handler.tags = ['anime']
handler.command = /^(crlogin|crlogout|crset|crrem|crstatus|crlist|crnotify|crstop|crstart|crdiag|crcheck|crinterval)$/i

if (!IS_TEST_CONTEXT) {
  ;(async () => {
    const cfg = loadCfg()
    if (cfg.loggedIn && cfg.accessToken) {
      _token = cfg.accessToken
      _tokenExp = cfg.tokenExp || 0
    }
    if (!cfg.cronDisabled) {
      startCron(null)
      startHealthCheck()
    }
    console.log(`[CR-Notify] Auto-inicio | Grupos: ${cfg.targetJids.length} | Modo: ${cfg.loggedIn ? 'Cuenta' : 'Anónimo'} | Cron: ${cfg.cronDisabled ? 'OFF' : 'ON'}`)
    console.log(`[CR-Notify] Delays → JID: ${SEND_JID_DELAY_MS}ms | Ep: ${SEND_DELAY_MS}ms | Browse: ${BROWSE_TIMEOUT_MS}ms`)
  })()
}

export default handler
export { getCronIntervalMs, getLatestEpisodes, getSeriesTitle, seasonOfTitle }
