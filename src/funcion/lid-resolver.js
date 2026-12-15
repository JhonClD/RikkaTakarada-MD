import { getUser as dbGetUser } from '../../lib/system/database.js'

const LID_SERVERS = ['@lid', '@hosted.lid']

function withTimeout(promise, ms = 8000) {
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
  ])
}
const PHONE_SERVERS = ['@s.whatsapp.net', '@c.us', '@hosted']

function getGlobalConn(conn) {
  return conn || global?.conn || null
}

function readCacheValue(cache, key) {
  if (!cache || !key) return null
  if (typeof cache.get === 'function') return cache.get(key) ?? null
  return Object.prototype.hasOwnProperty.call(cache, key) ? cache[key] : null
}

function iterStoreEntries(store) {
  if (!store) return []
  if (store instanceof Map) return Array.from(store.entries())
  if (Array.isArray(store)) return store.map((v, i) => [v?.id || String(i), v])
  if (typeof store === 'object') return Object.entries(store)
  return []
}

function normalizeText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
}

function isPlainDigits(value) {
  return typeof value === 'string' && /^\d+$/.test(value.trim())
}

function looksLikeRawJidOrPhone(text, jid = '') {
  if (!text || typeof text !== 'string') return true
  const t = text.trim()
  if (!t) return true
  if (t.includes('@')) return true
  const digitsOnly = t.replace(/[\s+()-]/g, '')
  const jidUser = cleanJid(jid).split('@')[0]
  return /^\d+$/.test(digitsOnly) && (digitsOnly === jidUser || digitsOnly.length >= 7)
}

export function isHostedLidJid(jid) {
  return typeof jid === 'string' && jid.trim().toLowerCase().endsWith('@hosted.lid')
}

export function isHostedPhoneJid(jid) {
  return typeof jid === 'string' && jid.trim().toLowerCase().endsWith('@hosted')
}

export function isLidJid(jid) {
  if (typeof jid !== 'string') return false
  const lower = jid.trim().toLowerCase()
  return LID_SERVERS.some(suffix => lower.endsWith(suffix))
}

export function isPhoneJid(jid) {
  if (typeof jid !== 'string') return false
  const lower = jid.trim().toLowerCase()
  return PHONE_SERVERS.some(suffix => lower.endsWith(suffix))
}

export function isGroupJid(jid) {
  return typeof jid === 'string' && jid.trim().toLowerCase().endsWith('@g.us')
}

export function isNewsletterJid(jid) {
  return typeof jid === 'string' && jid.trim().toLowerCase().endsWith('@newsletter')
}

export function isStatusJid(jid) {
  return typeof jid === 'string' && jid.trim().toLowerCase() === 'status@broadcast'
}

export function isBroadcastJid(jid) {
  return typeof jid === 'string' && jid.trim().toLowerCase().endsWith('@broadcast')
}

export function cleanJid(jid) {
  if (!jid || typeof jid !== 'string') return jid

  jid = jid.trim()
  if (!jid.includes('@')) return jid

  const atIndex = jid.lastIndexOf('@')
  let user = jid.slice(0, atIndex)
  const server = jid.slice(atIndex + 1).toLowerCase()

  if (user.includes(':')) {
    user = user.split(':')[0]
  }

  return `${user}@${server}`
}

export function getJidTypeLabel(jid) {
  jid = cleanJid(jid)
  if (!jid || typeof jid !== 'string') return 'Desconocido'
  if (isHostedLidJid(jid)) return 'LID Hosted (@hosted.lid)'
  if (jid.endsWith('@lid')) return 'LID Estándar (@lid)'
  if (isHostedPhoneJid(jid)) return 'Teléfono Hosted (@hosted)'
  if (jid.endsWith('@s.whatsapp.net')) return 'Teléfono WhatsApp (@s.whatsapp.net)'
  if (jid.endsWith('@c.us')) return 'Teléfono Legacy (@c.us)'
  if (isGroupJid(jid)) return 'Grupo (@g.us)'
  if (isNewsletterJid(jid)) return 'Canal / Newsletter (@newsletter)'
  if (isStatusJid(jid)) return 'Estados (status@broadcast)'
  if (isBroadcastJid(jid)) return 'Difusión (@broadcast)'
  return 'Otro JID'
}

export function toPhoneJid(value) {
  if (!value || typeof value !== 'string') return null
  const cleaned = cleanJid(value)

  if (isLidJid(cleaned) || isGroupJid(cleaned) || isNewsletterJid(cleaned) || isBroadcastJid(cleaned)) {
    return null
  }

  if (isPhoneJid(cleaned)) {
    const [user, server] = cleaned.split('@')
    const digits = user.replace(/\D/g, '')
    if (!digits) return null
    return server === 'c.us'
      ? `${digits}@s.whatsapp.net`
      : `${digits}@${server}`
  }

  if (cleaned.includes('@')) return null
  const digits = cleaned.replace(/\D/g, '')
  return digits.length >= 6 ? `${digits}@s.whatsapp.net` : null
}

export function toLidJid(value, preferredServer = 'lid') {
  if (!value || typeof value !== 'string') return null
  const cleaned = cleanJid(value)

  if (isLidJid(cleaned)) return cleaned
  if (cleaned.includes('@')) return null

  const digits = cleaned.replace(/\D/g, '')
  if (!digits) return null
  const server = preferredServer === 'hosted.lid' ? 'hosted.lid' : 'lid'
  return `${digits}@${server}`
}

function getMapping(conn) {
  const c = getGlobalConn(conn)
  return c?.signalRepository?.lidMapping || null
}

function getCache(conn) {
  return getMapping(conn)?.mappingCache || null
}

function getAllContactSources(conn) {
  const c = getGlobalConn(conn)
  return [
    c?.contacts,
    c?.store?.contacts,
    global?.store?.contacts,
  ].filter(Boolean)
}

function fromCacheLidToPn(lidJid, conn) {
  const cache = getCache(conn)
  if (!cache || !isLidJid(lidJid)) return null

  const cleaned = cleanJid(lidJid)
  const lid = cleaned.split('@')[0]
  const candidates = [`lid:${lid}`, cleaned, `${lid}@lid`, `${lid}@hosted.lid`, lid]

  for (const key of candidates) {
    const value = readCacheValue(cache, key)
    if (!value || typeof value !== 'string') continue
    if (isLidJid(value)) continue
    const pn = toPhoneJid(value)
    if (pn) return pn
  }

  return null
}

function fromCachePnToLid(phoneJid, conn) {
  const cache = getCache(conn)
  if (!cache || !isPhoneJid(phoneJid)) return null

  const cleaned = cleanJid(phoneJid)
  const pn = cleaned.split('@')[0]
  const candidates = [`pn:${pn}`, cleaned, `${pn}@s.whatsapp.net`, pn]

  for (const key of candidates) {
    const value = readCacheValue(cache, key)
    if (!value || typeof value !== 'string') continue
    if (isPhoneJid(value)) continue
    const lid = toLidJid(value)
    if (lid) return lid
  }

  return null
}

function fromOwnerConfig(jid) {
  const cleaned = cleanJid(jid)
  if (!cleaned || !Array.isArray(global?.owner)) return null
  const rawUser = cleaned.split('@')[0].replace(/\D/g, '')

  for (const entry of global.owner) {
    if (!Array.isArray(entry)) continue
    const [ownerNum, ownerName, , ownerLid] = entry
    const cleanNum = String(ownerNum || '').replace(/\D/g, '')
    const cleanLid = ownerLid ? cleanJid(String(ownerLid)) : null
    const cleanLidUser = cleanLid ? cleanLid.split('@')[0].replace(/\D/g, '') : ''

    const matchesPn = isPhoneJid(cleaned) && cleanNum && cleanNum === rawUser
    const matchesLid = isLidJid(cleaned) && cleanLid && (cleanLid === cleaned || (cleanLidUser && cleanLidUser === rawUser))

    if (matchesPn || matchesLid) {
      return {
        phoneJid: cleanNum ? `${cleanNum}@s.whatsapp.net` : null,
        lidJid: cleanLid && isLidJid(cleanLid) ? cleanLid : toLidJid(cleanLid),
        name: ownerName || null,
      }
    }
  }

  return null
}

function extractEntryFields(key, val) {
  if (!val || typeof val !== 'object') return null

  const id = cleanJid(val.id || val.jid || (typeof key === 'string' && key.includes('@') ? key : ''))
  const explicitLid = toLidJid(val.lid || val.lidJid || '')
  const lid = explicitLid
    || (isLidJid(id) ? id : null)
    || (typeof key === 'string' && isLidJid(cleanJid(key)) ? cleanJid(key) : null)

  const phoneJid = toPhoneJid(
    val.phoneNumber
      || val.pn
      || val.phone
      || val.number
      || (isPhoneJid(val.jid) ? val.jid : '')
      || (isPhoneJid(id) ? id : '')
      || (typeof key === 'string' && isPhoneJid(cleanJid(key)) ? cleanJid(key) : '')
  )

  const rawUsername = val.username || val.userName
  const username = rawUsername
    ? String(rawUsername).replace(/^@/, '').trim()
    : null

  const pushName = val.pushName || val.pushname || val.notify || val.notifyName || null
  const verifiedName = val.verifiedName || val.verifiedBizName || null
  const rawSavedName = val.name || val.vname || val.nombre || val.registeredName || null
  const savedName = (!isGroupJid(id || key) && rawSavedName && !looksLikeRawJidOrPhone(rawSavedName, id || phoneJid || lid))
    ? String(rawSavedName).trim()
    : null

  return {
    id: id || phoneJid || lid || null,
    lidJid: isLidJid(lid) ? lid : null,
    phoneJid: isPhoneJid(phoneJid) ? phoneJid : null,
    username,
    pushName,
    verifiedName,
    savedName,
  }
}

function findInLocalStoresSync(targetJid, conn, { deepScan = true } = {}) {
  const c = getGlobalConn(conn)
  const cleaned = cleanJid(targetJid)
  if (!cleaned) return null
  const targetUser = cleaned.split('@')[0]
  const searchingLid = isLidJid(cleaned)
  const searchingPn = isPhoneJid(cleaned)

  const best = {
    phoneJid: searchingPn ? toPhoneJid(cleaned) : null,
    lidJid: searchingLid ? cleaned : null,
    username: null,
    pushName: null,
    verifiedName: null,
    savedName: null,
  }

  const mergeEntry = info => {
    if (!info) return
    if (!best.phoneJid && info.phoneJid) best.phoneJid = info.phoneJid
    if (!best.lidJid && info.lidJid) best.lidJid = info.lidJid
    if (!best.username && info.username) best.username = info.username
    if (!best.pushName && info.pushName) best.pushName = info.pushName
    if (!best.verifiedName && info.verifiedName) best.verifiedName = info.verifiedName
    if (!best.savedName && info.savedName) best.savedName = info.savedName
  }

  const matchesTarget = info => {
    if (!info) return false
    if (info.id === cleaned || info.lidJid === cleaned || info.phoneJid === cleaned) return true
    if (searchingLid && info.lidJid?.split('@')[0] === targetUser) return true
    if (searchingPn && info.phoneJid?.split('@')[0] === targetUser) return true
    return false
  }

  for (const source of getAllContactSources(c)) {
    const direct = typeof source.get === 'function' ? source.get(cleaned) : source[cleaned]
    if (direct) mergeEntry(extractEntryFields(cleaned, direct))

    if (deepScan) {
      for (const [k, v] of iterStoreEntries(source)) {
        const info = extractEntryFields(k, v)
        if (matchesTarget(info)) mergeEntry(info)
      }
    }
  }

  if (c?.chats) {
    const directChat = typeof c.chats.get === 'function' ? c.chats.get(cleaned) : c.chats[cleaned]
    if (directChat) mergeEntry(extractEntryFields(cleaned, directChat))

    if (deepScan) {
      for (const [k, chatObj] of iterStoreEntries(c.chats)) {
        if (!isGroupJid(k)) {
          const chatInfo = extractEntryFields(k, chatObj)
          if (matchesTarget(chatInfo)) mergeEntry(chatInfo)
        }

        const participants = chatObj?.metadata?.participants
        if (Array.isArray(participants)) {
          for (const p of participants) {
            const pInfo = extractEntryFields(p.id || p.jid || p.lid, p)
            if (matchesTarget(pInfo)) mergeEntry(pInfo)
          }
        }
      }
    }
  }

  const dbUsers = {}
  for (const jid of [cleaned, best.phoneJid, best.lidJid].filter(Boolean)) {
    try { const u = dbGetUser(jid); if (u) dbUsers[jid] = u } catch {}
  }
  if (Object.keys(dbUsers).length) {
    for (const candidateKey of [cleaned, best.phoneJid, best.lidJid].filter(Boolean)) {
      const u = dbUsers[candidateKey]
      if (u) mergeEntry(extractEntryFields(candidateKey, u))
    }
  }

  const ownerMatch = fromOwnerConfig(cleaned)
  if (ownerMatch) {
    if (!best.phoneJid && ownerMatch.phoneJid) best.phoneJid = ownerMatch.phoneJid
    if (!best.lidJid && ownerMatch.lidJid) best.lidJid = ownerMatch.lidJid
    if (!best.savedName && ownerMatch.name) best.savedName = ownerMatch.name
  }

  for (const meObj of [c?.user, c?.authState?.creds?.me].filter(Boolean)) {
    const meInfo = extractEntryFields(meObj.id || '', meObj)
    if (matchesTarget(meInfo)) mergeEntry(meInfo)
  }

  return best
}

function getStoreMessagesList(msgContainer) {
  if (!msgContainer) return []
  if (Array.isArray(msgContainer)) return msgContainer
  if (Array.isArray(msgContainer.array)) return msgContainer.array
  if (msgContainer instanceof Map) return Array.from(msgContainer.values())
  if (typeof msgContainer.toJSON === 'function') {
    const json = msgContainer.toJSON()
    if (Array.isArray(json)) return json
  }
  if (typeof msgContainer === 'object') return Object.values(msgContainer)
  return []
}

function findInfoFromStoredMessages(targetJids, conn, preferredChat = null) {
  const c = getGlobalConn(conn)
  const cleanTargets = [...new Set((targetJids || []).filter(Boolean).map(cleanJid))]
  if (!cleanTargets.length || !c) return null

  const targetLids = new Set(cleanTargets.filter(isLidJid).map(j => j.split('@')[0]))
  const targetPns = new Set(cleanTargets.filter(isPhoneJid).map(j => j.split('@')[0]))

  const matchesMsgSender = msg => {
    if (!msg || typeof msg !== 'object') return false
    const k = msg.key || {}
    const jids = [
      k.participant,
      k.participantAlt,
      k.senderPn,
      k.participantPn,
      k.senderLid,
      k.participantLid,
      isGroupJid(k.remoteJid) ? null : k.remoteJid,
      isGroupJid(k.remoteJidAlt) ? null : k.remoteJidAlt,
      msg.participant,
      msg.sender,
    ]
      .filter(j => typeof j === 'string' && j.includes('@'))
      .map(cleanJid)

    for (const j of jids) {
      if (cleanTargets.includes(j)) return true
      const user = j.split('@')[0]
      if (isLidJid(j) && targetLids.has(user)) return true
      if (isPhoneJid(j) && targetPns.has(user)) return true
    }
    return false
  }

  const found = {
    pushName: null,
    verifiedName: null,
    phoneJid: null,
    lidJid: null,
  }

  const scanMsgList = list => {
    for (let i = list.length - 1; i >= 0; i--) {
      const msg = list[i]
      if (!matchesMsgSender(msg)) continue

      const k = msg.key || {}
      const allMsgJids = [
        k.participant,
        k.participantAlt,
        k.senderPn,
        k.participantPn,
        k.senderLid,
        k.participantLid,
        isGroupJid(k.remoteJid) ? null : k.remoteJid,
        isGroupJid(k.remoteJidAlt) ? null : k.remoteJidAlt,
        msg.sender,
      ].filter(j => typeof j === 'string' && j.includes('@')).map(cleanJid)

      if (!found.phoneJid) {
        const pn = allMsgJids.find(isPhoneJid)
        if (pn) found.phoneJid = toPhoneJid(pn)
      }
      if (!found.lidJid) {
        const lid = allMsgJids.find(isLidJid)
        if (lid) found.lidJid = lid
      }
      if (!found.pushName && msg.pushName && !looksLikeRawJidOrPhone(msg.pushName)) {
        found.pushName = String(msg.pushName).trim()
      }
      if (!found.verifiedName && msg.verifiedBizName && !looksLikeRawJidOrPhone(msg.verifiedBizName)) {
        found.verifiedName = String(msg.verifiedBizName).trim()
      }

      if (found.pushName && found.phoneJid && found.lidJid) return true
    }
    return false
  }

  const msgStores = [
    c?.messages,
    c?.store?.messages,
    global?.store?.messages,
  ].filter(Boolean)

  if (global?.msgStore instanceof Map) {
    scanMsgList([...global.msgStore.values()])
  }

  if (preferredChat) {
    const cleanPref = cleanJid(preferredChat)
    const prefChatObj = readCacheValue(c?.chats, cleanPref) || readCacheValue(c?.chats, preferredChat)
    if (prefChatObj?.messages && scanMsgList(getStoreMessagesList(prefChatObj.messages))) {
      return found
    }
    for (const store of msgStores) {
      const container = readCacheValue(store, cleanPref) || readCacheValue(store, preferredChat)
      if (container && scanMsgList(getStoreMessagesList(container))) return found
    }
  }

  for (const chatStore of [c?.chats, c?.store?.chats, global?.store?.chats].filter(Boolean)) {
    for (const [, chatObj] of iterStoreEntries(chatStore)) {
      if (chatObj?.messages && scanMsgList(getStoreMessagesList(chatObj.messages))) {
        return found
      }
    }
  }

  for (const store of msgStores) {
    for (const [, container] of iterStoreEntries(store)) {
      if (scanMsgList(getStoreMessagesList(container))) return found
    }
  }

  return found
}

async function fromAuthStateLidToPn(lidJid, conn) {
  const c = getGlobalConn(conn)
  const keys = c?.authState?.keys
  if (!keys?.get || !isLidJid(lidJid)) return null

  const cleaned = cleanJid(lidJid)
  const user = cleaned.split('@')[0]
  const candidates = [`${user}_reverse`, user, cleaned, `${user}@lid`, `${user}@hosted.lid`]

  try {
    const data = await keys.get('lid-mapping', candidates)
    if (!data || typeof data !== 'object') return null

    for (const key of candidates) {
      const raw = data[key]
      if (!raw) continue
      const str = typeof raw === 'string' ? raw : (raw.pn || raw.jid || raw.phoneNumber || '')
      if (!str || isLidJid(str)) continue
      const pn = toPhoneJid(str)
      if (pn) return pn
    }
  } catch {}

  return null
}

async function fromAuthStatePnToLid(phoneJid, conn) {
  const c = getGlobalConn(conn)
  const keys = c?.authState?.keys
  if (!keys?.get || !isPhoneJid(phoneJid)) return null

  const cleaned = cleanJid(phoneJid)
  const user = cleaned.split('@')[0]
  const candidates = [user, cleaned, `${user}@s.whatsapp.net`]

  try {
    const data = await keys.get('lid-mapping', candidates)
    if (!data || typeof data !== 'object') return null

    for (const key of candidates) {
      const raw = data[key]
      if (!raw) continue
      const str = typeof raw === 'string' ? raw : (raw.lid || raw.jid || raw.id || '')
      if (!str || isPhoneJid(str)) continue
      const lid = toLidJid(str)
      if (lid) return lid
    }
  } catch {}

  return null
}

export function resolveJidToPhone(jid, conn) {
  jid = cleanJid(jid)
  if (!jid || typeof jid !== 'string') return null

  if (isPhoneJid(jid)) {
    return jid.split('@')[0].replace(/\D/g, '') || null
  }

  if (isLidJid(jid)) {
    const resolved = fromCacheLidToPn(jid, conn)
      || findInLocalStoresSync(jid, conn, { deepScan: false })?.phoneJid
      || null
    return resolved ? resolved.split('@')[0].replace(/\D/g, '') : null
  }

  return jid.split('@')[0]?.replace(/[^0-9]/g, '') || null
}

export function resolveToPhoneJid(jid, conn) {
  jid = cleanJid(jid)
  if (!jid) return null

  if (isPhoneJid(jid)) {
    return toPhoneJid(jid)
  }

  if (isLidJid(jid)) {
    return fromCacheLidToPn(jid, conn)
      || findInLocalStoresSync(jid, conn, { deepScan: false })?.phoneJid
      || null
  }

  const phone = String(jid).replace(/[^0-9]/g, '')
  return phone ? `${phone}@s.whatsapp.net` : null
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
  if (!jid) return null
  if (isLidJid(jid)) return jid
  if (!isPhoneJid(jid)) return null

  return fromCachePnToLid(jid, conn)
    || findInLocalStoresSync(jid, conn, { deepScan: false })?.lidJid
    || null
}

export async function resolveToPhoneJidAsync(jid, conn) {
  const c = getGlobalConn(conn)
  jid = cleanJid(jid)
  if (!jid) return null

  if (!isLidJid(jid)) {
    return resolveToPhoneJid(jid, c) || jid
  }

  const mapping = getMapping(c)
  const user = jid.split('@')[0]
  const lidVariants = [...new Set([jid, `${user}@lid`, `${user}@hosted.lid`])]

  for (const variant of lidVariants) {
    try {
      const pn = await mapping?.getPNForLID?.(variant)
      if (pn && typeof pn === 'string' && !isLidJid(pn)) {
        const normalized = toPhoneJid(pn)
        if (normalized) return normalized
      }
    } catch {}
  }

  const fromCache = fromCacheLidToPn(jid, c)
  if (fromCache) return fromCache

  const fromAuth = await fromAuthStateLidToPn(jid, c)
  if (fromAuth) return fromAuth

  const fromLocal = findInLocalStoresSync(jid, c, { deepScan: true })?.phoneJid
  if (fromLocal) return fromLocal

  return jid
}

export async function getLidForJidAsync(jid, conn) {
  const c = getGlobalConn(conn)
  jid = cleanJid(jid)
  if (!jid) return null
  if (isLidJid(jid)) return jid
  if (!isPhoneJid(jid)) return null

  const mapping = getMapping(c)
  const user = jid.split('@')[0]
  const pnVariants = [...new Set([jid, `${user}@s.whatsapp.net`])]

  for (const variant of pnVariants) {
    try {
      const lid = await mapping?.getLIDForPN?.(variant)
      if (lid && typeof lid === 'string' && !isPhoneJid(lid)) {
        const normalized = toLidJid(lid)
        if (normalized) return normalized
      }
    } catch {}
  }

  const fromCache = fromCachePnToLid(jid, c)
  if (fromCache) return fromCache

  const fromAuth = await fromAuthStatePnToLid(jid, c)
  if (fromAuth) return fromAuth

  const fromLocal = findInLocalStoresSync(jid, c, { deepScan: true })?.lidJid
  if (fromLocal) return fromLocal

  try {
    if (typeof c?.onWhatsApp === 'function') {
      const res = await c.onWhatsApp(user)
      const first = Array.isArray(res) ? res[0] : res
      if (first?.lid && isLidJid(cleanJid(first.lid))) {
        return cleanJid(first.lid)
      }
    }
  } catch {}

  return null
}

const groupFetchCache = new WeakMap()
const GROUP_FETCH_TTL_MS = 30000

async function collectGroupMetadatas(conn, preferredChat, includeFetchAll = false) {
  const c = getGlobalConn(conn)
  const groups = []
  const seen = new Set()

  const addGroup = (chatId, meta, fallbackChatObj = null) => {
    const cleanChat = cleanJid(chatId)
    if (!cleanChat || !isGroupJid(cleanChat) || !meta || seen.has(cleanChat)) return
    const participants = Array.isArray(meta.participants)
      ? meta.participants
      : (Array.isArray(fallbackChatObj?.participants) ? fallbackChatObj.participants : null)
    if (!participants?.length) return
    seen.add(cleanChat)
    groups.push({
      chatId: cleanChat,
      metadata: {
        ...meta,
        participants,
        subject: meta.subject || fallbackChatObj?.subject || fallbackChatObj?.name || cleanChat,
      },
    })
  }

  if (preferredChat && isGroupJid(preferredChat)) {
    const cleanPref = cleanJid(preferredChat)
    const chatObj = readCacheValue(c?.chats, cleanPref) || readCacheValue(c?.chats, preferredChat) || null
    let meta = chatObj?.metadata || null
    if (typeof c?.groupMetadata === 'function') {
      try {
        const fresh = await c.groupMetadata(cleanPref)
        if (fresh?.participants?.length) meta = fresh
      } catch {}
    }
    if (meta) addGroup(cleanPref, meta, chatObj)
  }

  let fetchedAllOk = false
  if (includeFetchAll && typeof c?.groupFetchAllParticipating === 'function') {
    try {
      const cached = groupFetchCache.get(c)
      let allGroups = null
      if (cached && (Date.now() - cached.ts) < GROUP_FETCH_TTL_MS) {
        allGroups = cached.data
      } else {
        allGroups = await withTimeout(c.groupFetchAllParticipating(), 15000)
        if (allGroups && typeof allGroups === 'object') {
          groupFetchCache.set(c, { ts: Date.now(), data: allGroups })
        }
      }
      if (allGroups) {
        fetchedAllOk = true
        for (const [chatId, meta] of iterStoreEntries(allGroups)) {
          const cleanChat = cleanJid(chatId)
          const chatObj = readCacheValue(c?.chats, cleanChat) || readCacheValue(c?.chats, chatId)
          addGroup(cleanChat, meta, chatObj)
        }
      }
    } catch {}
  }

  const chatStores = [c?.chats, c?.store?.chats, global?.store?.chats].filter(Boolean)
  const missingMetaGroupIds = []

  for (const store of chatStores) {
    for (const [chatId, chatObj] of iterStoreEntries(store)) {
      const cleanChat = cleanJid(chatId)
      if (!isGroupJid(cleanChat) || seen.has(cleanChat)) continue
      const meta = chatObj?.metadata || (Array.isArray(chatObj?.participants) ? chatObj : null)
      if (meta?.participants?.length) {
        addGroup(cleanChat, meta, chatObj)
      } else if (includeFetchAll && !fetchedAllOk) {
        missingMetaGroupIds.push({ chatId: cleanChat, chatObj })
      }
    }
  }

  if (includeFetchAll && !fetchedAllOk && typeof c?.groupMetadata === 'function') {
    for (const { chatId, chatObj } of missingMetaGroupIds.slice(0, 30)) {
      if (seen.has(chatId)) continue
      try {
        const meta = await c.groupMetadata(chatId)
        if (meta?.participants?.length) addGroup(chatId, meta, chatObj)
      } catch {}
    }
  }

  return groups
}

function matchParticipantRecord(p, targetJid, conn = null) {
  if (!p || typeof p !== 'object') return null
  const cleaned = cleanJid(targetJid)
  if (!cleaned) return null
  const raw = cleaned.split('@')[0]
  const targetIsLid = isLidJid(cleaned)
  const targetIsPn = isPhoneJid(cleaned)

  const pId = cleanJid(p.id || '')
  const pJid = cleanJid(p.jid || '')
  let pLid = toLidJid(p.lid || '') || (isLidJid(pJid) ? pJid : null) || (isLidJid(pId) ? pId : null)
  let pPn = toPhoneJid(p.phoneNumber || p.pn || '')
    || (isPhoneJid(pJid) ? toPhoneJid(pJid) : null)
    || (isPhoneJid(pId) ? toPhoneJid(pId) : null)

  if (conn) {
    if (!pPn && pLid) pPn = fromCacheLidToPn(pLid, conn)
    if (!pLid && pPn) pLid = fromCachePnToLid(pPn, conn)
  }

  let isMatch = false
  if (pId === cleaned || pJid === cleaned || pLid === cleaned || pPn === cleaned) {
    isMatch = true
  } else if (raw) {
    if (targetIsLid && pLid?.split('@')[0] === raw) isMatch = true
    if (targetIsPn && pPn?.split('@')[0] === raw) isMatch = true
    if (!targetIsLid && !targetIsPn && (pId?.split('@')[0] === raw || pJid?.split('@')[0] === raw)) isMatch = true
  }

  if (!isMatch) return null

  return {
    phoneJid: pPn,
    lidJid: pLid,
    username: p.username ? String(p.username).replace(/^@/, '').trim() : null,
    pushName: p.notify || p.pushName || null,
    savedName: (p.name && !looksLikeRawJidOrPhone(p.name, pId || pPn || pLid)) ? p.name : null,
    admin: p.admin || null,
  }
}

export async function resolveFromParticipants(jid, conn, chat, options = {}) {
  jid = cleanJid(jid)
  const c = getGlobalConn(conn)
  if (!jid || !c) return null

  const groups = await collectGroupMetadatas(c, chat, Boolean(options.fetchAllGroups))

  for (const { metadata } of groups) {
    for (const p of metadata.participants || []) {
      const match = matchParticipantRecord(p, jid)
      if (!match) continue
      if (match.phoneJid) return match.phoneJid
      if (isPhoneJid(cleanJid(p.id || ''))) return cleanJid(p.id)
    }
  }

  return null
}

export async function resolveAnyJid(jid, conn, chat) {
  jid = cleanJid(jid)
  if (!jid) return null

  if (isPhoneJid(jid)) {
    return toPhoneJid(jid)
  }

  const fromMapping = await resolveToPhoneJidAsync(jid, conn)
  if (fromMapping && isPhoneJid(fromMapping)) {
    return fromMapping
  }

  const fromParticipants = await resolveFromParticipants(jid, conn, chat, { fetchAllGroups: false })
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

export async function resolveUserIdentity(target, conn, options = {}) {
  const c = getGlobalConn(conn)
  const {
    chat = null,
    hints = {},
    deepGroupScan = true,
  } = options

  const seedJids = [
    target,
    ...(hints.candidateJids || []),
    ...(hints.alternateJids || []),
  ]
    .filter(j => typeof j === 'string' && j.trim())
    .map(cleanJid)

  const foundPhone = seedJids.find(isPhoneJid)
  let phoneJid = foundPhone ? toPhoneJid(foundPhone) : null
  let lidJid = seedJids.find(isLidJid) || null
  const otherJid = seedJids.find(j => !isPhoneJid(j) && !isLidJid(j)) || null

  const names = {
    username: hints.username ? String(hints.username).replace(/^@/, '').trim() : null,
    pushName: hints.pushName || null,
    savedName: hints.savedName || null,
    verifiedName: hints.verifiedName || null,
    dbName: null,
    displayName: null,
  }

  const sources = new Set(hints.sources || [])
  const commonGroups = []
  let bio = null
  let businessProfile = null

  const mergeLocalInfo = (info, sourceName) => {
    if (!info) return
    if (!phoneJid && info.phoneJid) {
      phoneJid = info.phoneJid
      if (sourceName) sources.add(sourceName)
    }
    if (!lidJid && info.lidJid) {
      lidJid = info.lidJid
      if (sourceName) sources.add(sourceName)
    }
    if (!names.username && info.username) names.username = info.username
    if (!names.pushName && info.pushName) names.pushName = info.pushName
    if (!names.verifiedName && info.verifiedName) names.verifiedName = info.verifiedName
    if (!names.savedName && info.savedName) names.savedName = info.savedName
  }

  for (const jid of [...new Set([phoneJid, lidJid].filter(Boolean))]) {
    mergeLocalInfo(findInLocalStoresSync(jid, c, { deepScan: true }), 'stores_locales')
  }

  if (lidJid && !phoneJid) {
    const resolvedPn = await resolveToPhoneJidAsync(lidJid, c)
    if (resolvedPn && isPhoneJid(resolvedPn)) {
      phoneJid = toPhoneJid(resolvedPn)
      sources.add('lidMapping/authState')
    }
  }

  if (phoneJid && !lidJid) {
    const resolvedLid = await getLidForJidAsync(phoneJid, c)
    if (resolvedLid && isLidJid(resolvedLid)) {
      lidJid = resolvedLid
      sources.add('lidMapping/authState')
    }
  }

  const primaryCheckJids = () => [...new Set([phoneJid, lidJid].filter(Boolean))]

  const msgHintInfo = findInfoFromStoredMessages(primaryCheckJids(), c, chat)
  if (msgHintInfo) {
    mergeLocalInfo(msgHintInfo, 'historial_mensajes')
  }

  const groups = await collectGroupMetadatas(c, chat, Boolean(deepGroupScan))

  const scannedGroupIds = new Set()
  const scanGroups = groupList => {
    for (const { chatId, metadata } of groupList) {
      if (scannedGroupIds.has(chatId) && phoneJid && lidJid) continue
      scannedGroupIds.add(chatId)
      for (const p of metadata.participants || []) {
        for (const qJid of primaryCheckJids()) {
          const match = matchParticipantRecord(p, qJid, c)
          if (!match) continue
          mergeLocalInfo(match, chatId === cleanJid(chat) ? 'grupo_actual' : 'otro_grupo')
          commonGroups.push({
            id: chatId,
            subject: metadata.subject || chatId,
            admin: match.admin,
          })
          break
        }
      }
    }
  }

  const prevPnBeforeGroups = phoneJid
  const prevLidBeforeGroups = lidJid
  scanGroups(groups)

  if (phoneJid !== prevPnBeforeGroups || lidJid !== prevLidBeforeGroups) {
    scanGroups(groups)
  }

  for (const jid of primaryCheckJids()) {
    mergeLocalInfo(findInLocalStoresSync(jid, c, { deepScan: true }), 'stores_locales')
  }

  if (!names.pushName || !phoneJid || !lidJid) {
    const msgHintInfo2 = findInfoFromStoredMessages(primaryCheckJids(), c, chat)
    if (msgHintInfo2) mergeLocalInfo(msgHintInfo2, 'historial_mensajes')
  }

  const prevPnBeforeDb = phoneJid
  const prevLidBeforeDb = lidJid
  const dbUsers = {}
  for (const jid of primaryCheckJids()) {
    try { const u = dbGetUser(jid); if (u) dbUsers[jid] = u } catch {}
  }
  if (Object.keys(dbUsers).length) {
    for (const jid of primaryCheckJids()) {
      const u = dbUsers[jid]
      if (u) {
        const dbSaved = u.name || u.nombre || u.registeredName
        if (!names.dbName && dbSaved && !looksLikeRawJidOrPhone(dbSaved, jid)) names.dbName = String(dbSaved).trim()
        const dbPush = u.pushName || u.pushname || u.notify
        if (!names.pushName && dbPush && !looksLikeRawJidOrPhone(dbPush, jid)) names.pushName = String(dbPush).trim()
        if (!names.username && (u.username || u.userName)) names.username = String(u.username || u.userName).replace(/^@/, '').trim()
        if (!phoneJid && (u.jid || u.phone || u.number)) {
          const pn = toPhoneJid(String(u.jid || u.phone || u.number))
          if (pn) { phoneJid = pn; sources.add('db_users') }
        }
        if (!lidJid && u.lid) {
          const l = toLidJid(String(u.lid))
          if (l) { lidJid = l; sources.add('db_users') }
        }
      }
    }

    if ((lidJid && !phoneJid) || (phoneJid && !lidJid) || !names.pushName) {
      const targetLidUser = lidJid ? lidJid.split('@')[0] : null
      const targetPnUser = phoneJid ? phoneJid.split('@')[0] : null
      for (const [k, u] of Object.entries(dbUsers)) {
        if (!u || typeof u !== 'object') continue
        const uLid = toLidJid(u.lid || '') || (isLidJid(cleanJid(k)) ? cleanJid(k) : null)
        const uPn = toPhoneJid(u.jid || u.phone || u.number || (isPhoneJid(cleanJid(k)) ? cleanJid(k) : ''))
        const hit =
          (targetLidUser && uLid?.split('@')[0] === targetLidUser)
          || (targetPnUser && uPn?.split('@')[0] === targetPnUser)
        if (hit) {
          if (!phoneJid && uPn) { phoneJid = uPn; sources.add('db_users') }
          if (!lidJid && uLid && isLidJid(uLid)) { lidJid = uLid; sources.add('db_users') }
          const dbSaved = u.name || u.nombre || u.registeredName
          if (!names.dbName && dbSaved && !looksLikeRawJidOrPhone(dbSaved, uPn || uLid)) names.dbName = String(dbSaved).trim()
          const dbPush = u.pushName || u.pushname || u.notify
          if (!names.pushName && dbPush && !looksLikeRawJidOrPhone(dbPush, uPn || uLid)) names.pushName = String(dbPush).trim()
          if (!names.username && (u.username || u.userName)) names.username = String(u.username || u.userName).replace(/^@/, '').trim()
          break
        }
      }
    }
  }

  if (phoneJid !== prevPnBeforeDb || lidJid !== prevLidBeforeDb) {
    scanGroups(groups)
  }

  const allTargets = primaryCheckJids()
  const userTargets = allTargets.filter(jid => isPhoneJid(jid) || isLidJid(jid))

  if (!names.username && userTargets.length && typeof c?.getUsernames === 'function') {
    try {
      let res = await withTimeout(c.getUsernames(...userTargets))
      if (!Array.isArray(res) && !res?.length) {
        res = await withTimeout(c.getUsernames(userTargets))
      }
      const list = Array.isArray(res) ? res : (res ? [res] : [])
      for (const entry of list) {
        const uname = entry?.username || entry?.userName
        if (uname && String(uname).trim()) {
          names.username = String(uname).replace(/^@/, '').trim()
          sources.add('getUsernames')
          break
        }
      }
    } catch {}
  }

  if (typeof c?.getName === 'function') {
    for (const jid of userTargets) {
      try {
        const gName = await Promise.resolve(c.getName(jid))
        if (gName && !looksLikeRawJidOrPhone(gName, jid)) {
          if (!names.savedName) names.savedName = String(gName).trim()
        }
      } catch {}
    }
  }

  for (const jid of userTargets) {
    if (!bio && typeof c?.fetchStatus === 'function') {
      try {
        const st = await withTimeout(c.fetchStatus(jid), 6000)
        const item = Array.isArray(st) ? st[0] : st
        const statusText = typeof item === 'string'
          ? item
          : (typeof item?.status === 'string' ? item.status : item?.status?.status)
        if (statusText && String(statusText).trim()) {
          bio = String(statusText).trim()
        }
      } catch {}
    }
    if (!businessProfile && typeof c?.getBusinessProfile === 'function') {
      try {
        const bp = await withTimeout(c.getBusinessProfile(jid), 6000)
        if (bp && (bp.description || bp.category || bp.email || bp.website?.length)) {
          businessProfile = bp
        }
      } catch {}
    }
  }

  if (!bio && businessProfile?.description) {
    bio = String(businessProfile.description).trim()
  }

  names.displayName =
    names.pushName
    || names.savedName
    || names.verifiedName
    || names.dbName
    || (names.username ? `@${names.username}` : null)

  const primaryJid = phoneJid || lidJid || otherJid || null
  const phone = phoneJid ? phoneJid.split('@')[0].replace(/\D/g, '') : null
  const lidId = lidJid ? lidJid.split('@')[0].replace(/\D/g, '') : null

  const uniqueGroups = []
  const seenGroupIds = new Set()
  for (const g of commonGroups) {
    if (!seenGroupIds.has(g.id)) {
      seenGroupIds.add(g.id)
      let subject = g.subject
      if ((!subject || subject === g.id) && typeof c?.getName === 'function') {
        try {
          const gName = await Promise.resolve(c.getName(g.id))
          if (gName && !gName.includes('@')) subject = String(gName).trim()
        } catch {}
      }
      uniqueGroups.push({ ...g, subject: subject || g.id })
    }
  }

  return {
    primaryJid,
    phoneJid,
    phone,
    lidJid,
    lidId,
    otherJid,
    type: getJidTypeLabel(lidJid || primaryJid),
    names,
    bio,
    businessProfile,
    commonGroups: uniqueGroups,
    sources: Array.from(sources),
    unresolved: Boolean(lidJid && !phoneJid),
  }
}

export async function findUserByQuery(rawQuery, conn, chat) {
  const c = getGlobalConn(conn)
  let query = String(rawQuery || '').trim()
  if (!query) return { targetJid: null, hints: {}, matches: [] }

  // Enlaces wa.me/@username y wa.me/<número>
  const waMe = query.match(/(?:https?:\/\/)?(?:wa\.me|api\.whatsapp\.com\/send\/?\?phone=)\/?(@?\+?[\w.]+)/i)
  if (waMe) {
    query = waMe[1].replace(/^\+/, '')
    if (/^\d{5,15}$/.test(query)) {
      if (query.length < 10) {
        return {
          targetJid: null,
          hints: { error: `El número \`+${query}\` está incompleto. Revisa que lleve el código de país, por ejemplo \`wa.me/+51911111111\`.` },
          matches: [],
        }
      }
      if (typeof c?.onWhatsApp === 'function') {
        try {
          const res = await withTimeout(c.onWhatsApp(query), 8000)
          const first = Array.isArray(res) ? res[0] : res
          if (!first?.exists) {
            return {
              targetJid: null,
              hints: { error: `El número \`+${query}\` no existe en WhatsApp o está incompleto. Revisa que lleve el código de país, por ejemplo \`wa.me/+51911111111\`.` },
              matches: [],
            }
          }
        } catch {}
      }
      return {
        targetJid: `${query}@s.whatsapp.net`,
        hints: { candidateJids: [`${query}@s.whatsapp.net`], sources: ['wa_me_numero'] },
        matches: [],
      }
    }
  }

  if (query.includes('@') && !query.startsWith('@')) {
    const cleaned = cleanJid(query)
    return {
      targetJid: cleaned,
      hints: { sources: ['jid_directo'] },
      matches: [],
    }
  }

  const withoutAt = query.replace(/^@+/, '').trim()
  const compactDigits = withoutAt.replace(/[\s+().-]/g, '')

  if (isPlainDigits(compactDigits) && compactDigits.length >= 5) {
    const lidStandard = `${compactDigits}@lid`
    const lidHosted = `${compactDigits}@hosted.lid`

    const localAsLid =
      findInLocalStoresSync(lidStandard, c, { deepScan: true })?.lidJid
      || findInLocalStoresSync(lidHosted, c, { deepScan: true })?.lidJid
      || (fromCacheLidToPn(lidStandard, c) ? lidStandard : null)
      || (await fromAuthStateLidToPn(lidStandard, c) ? lidStandard : null)

    let onWaResult = null
    if (typeof c?.onWhatsApp === 'function') {
      try {
        const res = await c.onWhatsApp(compactDigits)
        const first = Array.isArray(res) ? res[0] : res
        if (first?.exists) onWaResult = first
      } catch {}
    }

    if (onWaResult?.exists && onWaResult?.jid) {
      const pnJid = cleanJid(onWaResult.jid)
      const hintLid = onWaResult.lid ? cleanJid(onWaResult.lid) : localAsLid
      return {
        targetJid: pnJid,
        hints: {
          candidateJids: [pnJid, hintLid].filter(Boolean),
          sources: ['onWhatsApp'],
        },
        matches: [],
      }
    }

    if (localAsLid) {
      return {
        targetJid: localAsLid,
        hints: {
          candidateJids: [localAsLid],
          sources: ['lid_detectado_local'],
        },
        matches: [],
      }
    }

    const groups = await collectGroupMetadatas(c, chat, true)
    for (const { metadata } of groups) {
      for (const p of metadata.participants || []) {
        const match = matchParticipantRecord(p, lidStandard, c)
        if (match?.lidJid) {
          return {
            targetJid: match.lidJid,
            hints: {
              candidateJids: [match.lidJid, match.phoneJid].filter(Boolean),
              username: match.username,
              pushName: match.pushName,
              savedName: match.savedName,
              sources: ['grupo_lid'],
            },
            matches: [],
          }
        }
      }
    }

    if (compactDigits.length >= 13) {
      return {
        targetJid: lidStandard,
        hints: {
          candidateJids: [lidStandard],
          ambiguousBareDigits: compactDigits,
          sources: ['heuristica_lid'],
        },
        matches: [],
      }
    }

    return {
      targetJid: `${compactDigits}@s.whatsapp.net`,
      hints: { sources: ['numero_directo'] },
      matches: [],
    }
  }

  const needle = normalizeText(withoutAt)
  if (!needle) return { targetJid: null, hints: {}, matches: [] }

  for (const methodName of ['lookupUsername', 'findUserByUsername', 'resolveUsername', 'getLIDForUsername', 'fetchUsername']) {
    if (typeof c?.[methodName] === 'function') {
      try {
        const res = await withTimeout(c[methodName](withoutAt), 10000)
        const foundJid = cleanJid(res?.jid || res?.lid || res?.id || (typeof res === 'string' ? res : ''))
        if (foundJid && foundJid.includes('@')) {
          return {
            targetJid: foundJid,
            hints: {
              username: withoutAt,
              candidateJids: [foundJid, res?.lid ? cleanJid(res.lid) : null, res?.pn ? cleanJid(res.pn) : null, res?.phoneNumber ? toPhoneJid(res.phoneNumber) : null].filter(Boolean),
              sources: [`baileys_${methodName}`],
            },
            matches: [],
          }
        }
      } catch {}
    }
  }

  const candidates = new Map()
  const addCandidate = (info, fallbackSource) => {
    if (!info) return
    const key = info.phoneJid || info.lidJid || info.id
    if (!key || isGroupJid(key) || isNewsletterJid(key) || isBroadcastJid(key)) return

    const fields = [
      { val: info.username, weight: 10 },
      { val: info.pushName, weight: 4 },
      { val: info.savedName, weight: 3 },
      { val: info.verifiedName, weight: 2 },
    ]

    let bestScore = 0
    for (const f of fields) {
      const norm = normalizeText(f.val)
      if (!norm) continue
      if (norm === needle) bestScore = Math.max(bestScore, 100 + f.weight)
      else if (norm.startsWith(needle)) bestScore = Math.max(bestScore, 70 + f.weight)
      else if (norm.includes(needle)) bestScore = Math.max(bestScore, 40 + f.weight)
    }

    if (bestScore === 0) return

    const existing = candidates.get(key)
    if (!existing || bestScore > existing.score) {
      candidates.set(key, {
        ...info,
        key,
        score: bestScore,
        source: existing?.source || fallbackSource,
      })
    }
  }

  for (const source of getAllContactSources(c)) {
    for (const [k, v] of iterStoreEntries(source)) {
      addCandidate(extractEntryFields(k, v), 'contacts')
    }
  }

  if (c?.chats) {
    for (const [k, chatObj] of iterStoreEntries(c.chats)) {
      if (!isGroupJid(k)) {
        addCandidate(extractEntryFields(k, chatObj), 'chats')
      }
    }
  }

  const groups = await collectGroupMetadatas(c, chat, true)
  for (const { metadata } of groups) {
    for (const p of metadata.participants || []) {
      addCandidate(extractEntryFields(p.id || p.jid || p.lid, p), 'participants')
    }
  }

  const addMessageCandidate = msg => {
    if (!msg || typeof msg !== 'object' || !msg.pushName) return
    const k = msg.key || {}
    const jids = [
      k.participant,
      k.participantAlt,
      k.senderPn,
      k.participantPn,
      k.senderLid,
      k.participantLid,
      isGroupJid(k.remoteJid) ? null : k.remoteJid,
      isGroupJid(k.remoteJidAlt) ? null : k.remoteJidAlt,
      msg.participant,
      msg.sender,
    ].filter(j => typeof j === 'string' && j.includes('@')).map(cleanJid)

    if (!jids.length) return
    const pn = jids.find(isPhoneJid)
    const lid = jids.find(isLidJid)
    addCandidate({
      id: pn || lid || jids[0],
      phoneJid: pn ? toPhoneJid(pn) : null,
      lidJid: lid || null,
      username: null,
      pushName: !looksLikeRawJidOrPhone(msg.pushName) ? String(msg.pushName).trim() : null,
      verifiedName: msg.verifiedBizName ? String(msg.verifiedBizName).trim() : null,
      savedName: null,
    }, 'historial_mensajes')
  }

  for (const chatStore of [c?.chats, c?.store?.chats, global?.store?.chats].filter(Boolean)) {
    for (const [, chatObj] of iterStoreEntries(chatStore)) {
      if (chatObj?.messages) {
        const list = getStoreMessagesList(chatObj.messages)
        for (let i = list.length - 1; i >= 0; i--) addMessageCandidate(list[i])
      }
    }
  }

  for (const store of [c?.messages, c?.store?.messages, global?.store?.messages].filter(Boolean)) {
    for (const [, container] of iterStoreEntries(store)) {
      const list = getStoreMessagesList(container)
      for (let i = list.length - 1; i >= 0; i--) addMessageCandidate(list[i])
    }
  }

  // db_users: sin índice global; se consulta por JID en resolveUserIdentity

  if (Array.isArray(global?.owner)) {
    for (const entry of global.owner) {
      if (!Array.isArray(entry)) continue
      const [ownerNum, ownerName, , ownerLid] = entry
      addCandidate({
        id: ownerNum ? `${String(ownerNum).replace(/\D/g, '')}@s.whatsapp.net` : cleanJid(ownerLid),
        phoneJid: ownerNum ? `${String(ownerNum).replace(/\D/g, '')}@s.whatsapp.net` : null,
        lidJid: ownerLid ? cleanJid(String(ownerLid)) : null,
        savedName: ownerName || null,
      }, 'owner')
    }
  }

  const sorted = Array.from(candidates.values()).sort((a, b) => b.score - a.score)
  if (!sorted.length) {
    return { targetJid: null, hints: {}, matches: [] }
  }

  const top = sorted[0]
  return {
    targetJid: top.phoneJid || top.lidJid || top.id,
    hints: {
      candidateJids: [top.phoneJid, top.lidJid, top.id].filter(Boolean),
      username: top.username,
      pushName: top.pushName,
      savedName: top.savedName,
      verifiedName: top.verifiedName,
      sources: [top.source],
    },
    matches: sorted.slice(0, 6),
  }
}
