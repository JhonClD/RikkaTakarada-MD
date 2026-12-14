export function isLidJid(jid) {
  return typeof jid === 'string' && (jid.endsWith('@lid') || jid.endsWith('@hosted.lid'))
}

export function isPhoneJid(jid) {
  return typeof jid === 'string' && (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@c.us') || jid.endsWith('@hosted'))
}

export function isGroupJid(jid) {
  return typeof jid === 'string' && jid.endsWith('@g.us')
}

export function isNewsletterJid(jid) {
  return typeof jid === 'string' && jid.endsWith('@newsletter')
}

export function isStatusJid(jid) {
  return jid === 'status@broadcast'
}

export function isBroadcastJid(jid) {
  return typeof jid === 'string' && jid.endsWith('@broadcast')
}

export function cleanJid(jid) {
  if (!jid || typeof jid !== 'string') return jid

  jid = jid.trim()

  if (/:\d+@/.test(jid)) {
    const [user, server] = jid.split('@')
    return `${user.split(':')[0]}@${server}`
  }

  return jid
}

function toPhoneJid(value) {
  if (!value || typeof value !== 'string') return null

  const jid = cleanJid(value.includes('@') ? value : `${value.replace(/\D/g, '')}@s.whatsapp.net`)

  if (!isPhoneJid(jid)) return null

  const user = jid.split('@')[0]

  return user ? `${user}@s.whatsapp.net` : null
}

function cleanUsername(value) {
  if (!value || typeof value !== 'string') return null

  return value.trim().replace(/^@/, '').toLowerCase() || null
}

function readParticipant(p) {
  const ids = [p?.id, p?.jid, p?.lid].map(cleanJid).filter(Boolean)

  return {
    lid: ids.find(isLidJid) || null,
    phone: [p?.phoneNumber, ...ids].map(toPhoneJid).find(Boolean) || null,
    username: cleanUsername(p?.username || p?.participantUsername)
  }
}

function getMapping(conn) {
  return conn?.signalRepository?.lidMapping
    || global?.conn?.signalRepository?.lidMapping
    || null
}

function getCache(conn) {
  return getMapping(conn)?.mappingCache || null
}

function fromCacheLidToPn(lidJid, conn) {
  const cache = getCache(conn)

  if (!cache || !isLidJid(lidJid)) return null

  const lid = cleanJid(lidJid).split('@')[0]
  const value = cache.get(`lid:${lid}`)

  return toPhoneJid(value)
}

function fromCachePnToLid(phoneJid, conn) {
  const cache = getCache(conn)

  if (!cache || !isPhoneJid(phoneJid)) return null

  const pn = cleanJid(phoneJid).split('@')[0]
  const value = cache.get(`pn:${pn}`)

  if (!value || typeof value !== 'string') return null

  return value.includes('@')
    ? cleanJid(value)
    : `${value}@lid`
}

export function resolveJidToPhone(jid, conn) {
  const phoneJid = resolveToPhoneJid(jid, conn)

  return phoneJid ? phoneJid.split('@')[0] : null
}

export function resolveToPhoneJid(jid, conn) {
  jid = cleanJid(jid)

  if (!jid) return null

  return isLidJid(jid)
    ? fromCacheLidToPn(jid, conn)
    : toPhoneJid(String(jid))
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

export async function resolveToPhoneJidAsync(jid, conn) {
  jid = cleanJid(jid)

  if (!jid) return null

  if (!isLidJid(jid)) {
    return resolveToPhoneJid(jid, conn) || jid
  }

  const mapping = getMapping(conn)

  try {
    const pn = toPhoneJid(await mapping?.getPNForLID?.(jid))

    if (pn) return pn
  } catch {}

  return resolveToPhoneJid(jid, conn) || jid
}

export async function getLidForJidAsync(jid, conn) {
  jid = cleanJid(jid)

  if (!jid || !isPhoneJid(jid)) return null

  const mapping = getMapping(conn)

  try {
    const lid = await mapping?.getLIDForPN?.(jid)

    if (lid && typeof lid === 'string') {
      return cleanJid(lid.includes('@') ? lid : `${lid}@lid`)
    }
  } catch {}

  return getLidForJid(jid, conn)
}

export async function resolveFromParticipants(jid, conn, chat) {
  jid = cleanJid(jid)

  if (!jid || !conn || !isGroupJid(chat)) return null

  let metadata = null

  try {
    metadata = conn.chats?.[chat]?.metadata || await conn.groupMetadata(chat)
  } catch {}

  const user = jid.split('@')[0]

  for (const p of metadata?.participants || []) {
    const entry = readParticipant(p)
    const key = isLidJid(jid) ? entry.lid : entry.phone

    if (key?.split('@')[0] === user && entry.phone) return entry.phone
  }

  return null
}

export async function findUser(query, conn, chat, known = {}) {
  const jid = cleanJid(query)
  const found = {
    lid: isLidJid(jid) ? jid : null,
    phone: toPhoneJid(known.phone) || (isPhoneJid(jid) ? toPhoneJid(jid) : null),
    username: cleanUsername(known.username)
  }
  const wanted = found.lid || found.phone ? null : cleanUsername(jid)

  const absorb = p => {
    const entry = readParticipant(p)
    const hit = (wanted && entry.username === wanted)
      || (found.lid && entry.lid === found.lid)
      || (found.phone && entry.phone === found.phone)

    if (!hit) return

    found.lid ||= entry.lid
    found.phone ||= entry.phone
    found.username ||= entry.username
  }

  const complete = async () => {
    if (found.lid && !found.phone) {
      const pn = await resolveToPhoneJidAsync(found.lid, conn)
      if (isPhoneJid(pn)) found.phone = pn
    }

    if (found.phone && !found.lid) {
      found.lid = await getLidForJidAsync(found.phone, conn)
    }
  }

  if (isGroupJid(chat)) {
    try {
      (await conn.groupMetadata(chat))?.participants?.forEach(absorb)
    } catch {}
  }

  for (const source of [conn.contacts, conn.store?.contacts, conn.chats]) {
    Object.values(source || {}).forEach(absorb)
  }

  await complete()

  if (!found.lid || !found.phone) {
    try {
      const groups = await conn.groupFetchAllParticipating()
      Object.values(groups || {}).forEach(group => group.participants?.forEach(absorb))
    } catch {}

    await complete()
  }

  return found
}

export async function resolveAnyJid(jid, conn, chat) {
  jid = cleanJid(jid)

  if (!jid) return null

  if (isPhoneJid(jid)) {
    return jid.endsWith('@c.us')
      ? `${jid.split('@')[0]}@s.whatsapp.net`
      : jid
  }

  const fromMapping = await resolveToPhoneJidAsync(jid, conn)

  if (fromMapping && isPhoneJid(fromMapping)) {
    return fromMapping
  }

  const fromParticipants = await resolveFromParticipants(jid, conn, chat)

  if (fromParticipants && isPhoneJid(fromParticipants)) {
    return fromParticipants
  }

  return jid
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
