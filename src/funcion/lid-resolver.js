const PHONE_SERVERS = new Set(['s.whatsapp.net', 'c.us', 'hosted'])
const LID_SERVERS = new Set(['lid', 'hosted.lid'])
const META_TTL = 30_000
const META_MAX = 200

const metaCache = new Map()
const metaInflight = new Map()

const serverOf = jid =>
  typeof jid === 'string' && jid.includes('@') ? jid.slice(jid.lastIndexOf('@') + 1) : ''

export const jidUser = jid =>
  typeof jid === 'string' ? jid.split('@')[0].split(':')[0] : ''

export const isLidJid = jid => LID_SERVERS.has(serverOf(jid))
export const isPhoneJid = jid => PHONE_SERVERS.has(serverOf(jid))
export const isGroupJid = jid => serverOf(jid) === 'g.us'
export const isNewsletterJid = jid => serverOf(jid) === 'newsletter'
export const isStatusJid = jid => jid === 'status@broadcast'
export const isBroadcastJid = jid => serverOf(jid) === 'broadcast'

export function cleanJid(jid) {
  if (!jid || typeof jid !== 'string') return jid
  jid = jid.trim()

  const at = jid.indexOf('@')
  if (at === -1) return jid

  const user = jid.slice(0, at)
  const colon = user.indexOf(':')

  return colon === -1 ? jid : `${user.slice(0, colon)}@${jid.slice(at + 1)}`
}

function toPhoneJid(value) {
  if (!value || typeof value !== 'string') return null

  const jid = cleanJid(value.includes('@') ? value : `${value.replace(/\D/g, '')}@s.whatsapp.net`)

  if (!isPhoneJid(jid) || !jidUser(jid)) return null

  return jid.endsWith('@c.us') ? `${jidUser(jid)}@s.whatsapp.net` : jid
}

function toLidJid(value) {
  if (!value || typeof value !== 'string') return null

  const jid = cleanJid(value.includes('@') ? value : `${value.replace(/\D/g, '')}@lid`)

  return isLidJid(jid) && jidUser(jid) ? jid : null
}

export function getAlternatePhoneJid(key) {
  if (!key) return null

  for (const v of [key.participantAlt, key.remoteJidAlt, key.senderPn, key.participantPn]) {
    const pn = toPhoneJid(v)
    if (pn) return pn
  }

  return null
}

function getMapping(conn) {
  return conn?.signalRepository?.lidMapping
    || global?.conn?.signalRepository?.lidMapping
    || null
}

function cacheGet(conn, key) {
  try {
    return getMapping(conn)?.mappingCache?.get?.(key) ?? null
  } catch {
    return null
  }
}

function fromCacheLidToPn(lidJid, conn) {
  if (!isLidJid(lidJid)) return null
  return toPhoneJid(cacheGet(conn, `lid:${jidUser(lidJid)}`))
}

function fromCachePnToLid(phoneJid, conn) {
  if (!isPhoneJid(phoneJid)) return null
  return toLidJid(cacheGet(conn, `pn:${jidUser(phoneJid)}`))
}

async function fromMappingLidToPn(lidJid, conn) {
  try {
    return toPhoneJid(await getMapping(conn)?.getPNForLID?.(lidJid))
  } catch {
    return null
  }
}

async function fromMappingPnToLid(phoneJid, conn) {
  try {
    return toLidJid(await getMapping(conn)?.getLIDForPN?.(phoneJid))
  } catch {
    return null
  }
}

async function persistMapping(lid, pn, conn) {
  try {
    await getMapping(conn)?.storeLIDPNMappings?.([{ lid, pn }])
  } catch {}
}

async function fetchMetadata(conn, chat) {
  const hit = metaCache.get(chat)
  if (hit && Date.now() - hit.at < META_TTL) return hit.data

  if (metaInflight.has(chat)) return metaInflight.get(chat)

  const task = (async () => {
    try {
      const data = await conn.groupMetadata(chat)

      metaCache.set(chat, { at: Date.now(), data })
      if (metaCache.size > META_MAX) metaCache.delete(metaCache.keys().next().value)

      return data
    } catch {
      return null
    } finally {
      metaInflight.delete(chat)
    }
  })()

  metaInflight.set(chat, task)
  return task
}

function normalizeParticipant(p) {
  if (!p) return null

  const id = cleanJid(p.id || p.jid || '')

  return {
    id,
    lid: toLidJid(p.lid) || (isLidJid(id) ? id : null),
    pn: toPhoneJid(p.phoneNumber) || (isPhoneJid(id) ? toPhoneJid(id) : null),
  }
}

function findParticipant(participants, jid) {
  const raw = jidUser(jid)
  let loose = null

  for (const p of participants) {
    const e = normalizeParticipant(p)
    if (!e) continue

    if (e.id === jid || e.lid === jid || e.pn === jid) return e

    if (!loose && raw && [e.id, e.lid, e.pn].some(x => x && jidUser(x) === raw)) loose = e
  }

  return loose
}

async function findInChat(jid, conn, chat, want) {
  if (!jid || !conn || !isGroupJid(chat)) return null

  const local = conn.chats?.[chat]?.metadata?.participants

  if (local?.length) {
    const e = findParticipant(local, jid)
    if (e?.[want]) return e
  }

  const meta = await fetchMetadata(conn, chat)

  if (!meta?.participants?.length) return null

  const e = findParticipant(meta.participants, jid)
  return e?.[want] ? e : null
}

export async function resolveFromParticipants(jid, conn, chat) {
  jid = cleanJid(jid)
  return (await findInChat(jid, conn, chat, 'pn'))?.pn || null
}

export async function getLidFromParticipants(jid, conn, chat) {
  jid = cleanJid(jid)
  return (await findInChat(jid, conn, chat, 'lid'))?.lid || null
}

export function clearLidCaches() {
  metaCache.clear()
  metaInflight.clear()
}

export function resolveJidToPhone(jid, conn) {
  jid = cleanJid(jid)

  if (!jid || typeof jid !== 'string') return null

  if (isPhoneJid(jid)) return jidUser(jid)

  if (isLidJid(jid)) {
    const pn = fromCacheLidToPn(jid, conn)
    return pn ? jidUser(pn) : null
  }

  if (isGroupJid(jid) || isNewsletterJid(jid) || isBroadcastJid(jid)) return null

  return jid.split('@')[0].replace(/\D/g, '') || null
}

export function resolveToPhoneJid(jid, conn) {
  jid = cleanJid(jid)

  if (!jid || typeof jid !== 'string') return null

  if (isPhoneJid(jid)) return toPhoneJid(jid)

  if (isLidJid(jid)) return fromCacheLidToPn(jid, conn)

  if (jid.includes('@')) return null

  return toPhoneJid(jid)
}

export function normalizeSenderJid(jid, conn) {
  jid = cleanJid(jid)

  if (!jid) return jid

  return isLidJid(jid)
    ? (resolveToPhoneJid(jid, conn) || jid)
    : jid
}

export function getLidForJid(jid, conn) {
  jid = cleanJid(jid)

  if (!jid || !isPhoneJid(jid)) return null

  return fromCachePnToLid(jid, conn)
}

export async function resolveAnyJidDetailed(jid, conn, chat) {
  jid = cleanJid(jid)

  if (!jid || typeof jid !== 'string') return { jid: null, phoneJid: null, source: 'none' }

  if (!isLidJid(jid)) {
    const phoneJid = resolveToPhoneJid(jid, conn)
    return { jid: phoneJid || jid, phoneJid, source: phoneJid ? 'direct' : 'none' }
  }

  const hit = (phoneJid, source) => ({ jid: phoneJid, phoneJid, source })

  const cached = fromCacheLidToPn(jid, conn)
  if (cached) return hit(cached, 'cache')

  const mapped = await fromMappingLidToPn(jid, conn)
  if (mapped) return hit(mapped, 'mapping')

  const fromGroup = await resolveFromParticipants(jid, conn, chat)
  if (fromGroup) {
    persistMapping(jid, fromGroup, conn)
    return hit(fromGroup, 'participants')
  }

  return { jid, phoneJid: null, source: 'none' }
}

export async function resolveToPhoneJidAsync(jid, conn) {
  return (await resolveAnyJidDetailed(jid, conn)).jid
}

export async function resolveAnyJid(jid, conn, chat) {
  return (await resolveAnyJidDetailed(jid, conn, chat)).jid
}

export function resolveManyToPhoneJid(jids, conn, chat) {
  return Promise.all((jids || []).map(j => resolveAnyJid(j, conn, chat)))
}

export async function getLidForJidAsync(jid, conn, chat = null) {
  jid = cleanJid(jid)

  if (!jid || !isPhoneJid(jid)) return null

  return (
    await fromMappingPnToLid(jid, conn)
    || fromCachePnToLid(jid, conn)
    || (chat ? await getLidFromParticipants(jid, conn, chat) : null)
  )
}

export function resolveUserId(jid, conn, fallback = null) {
  return resolveJidToPhone(jid, conn) ?? fallback ?? null
}

export function normalizeParticipantEntry(p, conn) {
  if (!p) return ''

  const jid = typeof p === 'string'
    ? p
    : (
      p.phoneNumber
        ? (p.phoneNumber.includes('@') ? p.phoneNumber : `${p.phoneNumber}@s.whatsapp.net`)
        : (p.id || p.jid || p.lid || '')
    )

  return normalizeSenderJid(jid, conn) || jid || ''
}
