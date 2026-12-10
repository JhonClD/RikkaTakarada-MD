import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'

const MAX_WVD_BYTES = 512 * 1024
const MIN_WVD_BYTES = 1024

const normDir = (p) => path.resolve(p).replace(/[\\/]+$/, '')

function resolveAniDLRoot() {
  const configured = (process.env.ANIDL_DIR || process.env.ZERO_TWO_ANIDL_DIR || '').trim()
  const home = os.homedir()
  const bases = configured
    ? [configured]
    : [path.join(home, 'anidl'), path.join(process.cwd(), 'anidl')]

  // ANIDL_DIR puede apuntar a la raíz de aniDL o ya a su carpeta "app":
  // no dupliques el tramo /app/ si ya viene incluido.
  const candidates = []
  for (const base of bases) {
    const clean = normDir(base)
    candidates.push(clean)
    if (path.basename(clean).toLowerCase() !== 'app') candidates.push(path.join(clean, 'app'))
  }

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'widevine')) || fs.existsSync(path.join(dir, 'aniDL'))) return dir
  }
  return candidates[0]
}

function paths() {
  const root = resolveAniDLRoot()
  const wvDir = path.join(root, 'widevine')
  return {
    root,
    wvDir,
    active: path.join(wvDir, 'device.wvd'),
    backup: path.join(wvDir, 'device-backup.wvd'),
    store: path.join(wvDir, 'backups'),
  }
}

function ensureDirs(p) {
  fs.mkdirSync(p.wvDir, { recursive: true })
  fs.mkdirSync(p.store, { recursive: true })
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')
const shortSha = (buf) => sha256(buf).slice(0, 16)
const fmtBytes = (n = 0) => (n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`)
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-').replace('Z', '') + `-${crypto.randomBytes(2).toString('hex')}`

function validateWvd(buf) {
  if (!buf?.length) return 'El archivo está vacío.'
  if (buf.length < MIN_WVD_BYTES) return `Archivo demasiado pequeño (${fmtBytes(buf.length)}), ¿es un .wvd real?`
  if (buf.length > MAX_WVD_BYTES) return `Archivo demasiado grande (${fmtBytes(buf.length)}), el límite es 512 KB.`
  if (buf.subarray(0, 3).toString('latin1') !== 'WVD') return 'No parece un CDM Widevine válido (falta la firma "WVD").'
  return null
}

async function fetchFromUrl(conn, url) {
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const ab = await res.arrayBuffer()
  return Buffer.from(ab)
}

async function downloadQuoted(m, conn) {
  const q = m.quoted
  if (!q) return null
  if (typeof q.download === 'function') {
    const buf = await q.download()
    if (buf?.length) return Buffer.from(buf)
  }
  if (typeof conn?.downloadMediaMessage === 'function') {
    const buf = await conn.downloadMediaMessage(q)
    if (buf?.length) return Buffer.from(buf)
  }
  return null
}

function statusText(p) {
  const lines = ['꒰ ✰ ꒱ *CDM Widevine · aniDL* ⸙͎']
  if (fs.existsSync(p.active)) {
    const buf = fs.readFileSync(p.active)
    const st = fs.statSync(p.active)
    lines.push(`┊ ↳ Activa › \`${shortSha(buf)}\``)
    lines.push(`┊ ↳ Tamaño › ${fmtBytes(st.size)}`)
    lines.push(`┊ ↳ Instalada › ${st.mtime.toISOString().slice(0, 16).replace('T', ' ')} UTC`)
    lines.push(`┊ ↳ Ruta › \`${p.active}\``)
  } else {
    lines.push('┊ ↳ Activa › *ninguna* (aniDL usará la del propio aniDL si existe)')
  }
  const backups = fs.existsSync(p.store) ? fs.readdirSync(p.store).filter((f) => f.endsWith('.wvd')) : []
  lines.push(`┊ ↳ Respaldos › ${backups.length}`)
  if (fs.existsSync(p.backup)) lines.push('┊ ↳ CDM anterior guardada › sí (`device-backup.wvd`)')
  return lines.join('\n')
}

// Pila de CDM anteriores: `prev-*.wvd` en backups (la más nueva es la última sustituida).
function previousList(p) {
  if (!p.store || !fs.existsSync(p.store)) return []
  return fs
    .readdirSync(p.store)
    .filter((f) => f.startsWith('prev-') && f.endsWith('.wvd'))
    .sort()
}

function syncBackup(p, list) {
  fs.rmSync(p.backup, { force: true })
  const last = list[list.length - 1]
  if (last) {
    fs.copyFileSync(path.join(p.store, last), p.backup)
    fs.chmodSync(p.backup, 0o600)
  }
}

function revoke(p) {
  const prevs = previousList(p)
  if (prevs.length) {
    const last = prevs.pop()
    const src = path.join(p.store, last)
    const buf = fs.readFileSync(src)
    fs.rmSync(p.active, { force: true })
    fs.copyFileSync(src, p.active)
    fs.chmodSync(p.active, 0o600)
    fs.rmSync(src, { force: true })
    syncBackup(p, prevs)
    return {
      icon: '♻️',
      text: `CDM revertida a la anterior en uso (\`${shortSha(buf)}\`).${prevs.length ? ` Quedan ${prevs.length} más atrás.` : ''}`,
    }
  }
  if (fs.existsSync(p.active)) {
    ensureDirs(p)
    fs.renameSync(p.active, path.join(p.store, `revoked-${stamp()}.wvd`))
    syncBackup(p, [])
    return { icon: '🗑️', text: 'CDM activa retirada y guardada en `backups`. aniDL usará la CDM por defecto.' }
  }
  return { icon: '⚠️', text: 'No hay ninguna CDM instalada que revocar.' }
}

const handler = async (m, { conn, text, args, usedPrefix, command, isOwner }) => {
  if (!(isOwner ?? m.isOwner)) return m.reply('꒰ ✗ ꒱ Solo el *owner* puede gestionar la CDM.')
  const p = paths()
  const sub = (args[0] || '').toLowerCase()

  // ── Revocar ─────────────────────────────────────────────
  if (command === 'revokecdm' || command === 'cdmrevoke' || sub === 'revoke' || sub === 'revocar') {
    if (!fs.existsSync(p.wvDir)) return m.reply('❌ No encuentro la carpeta de aniDL. Define `ANIDL_DIR` en `.env` o instala aniDL.')
    ensureDirs(p)
    const r = revoke(p)
    await m.react?.(r.icon === '⚠️' ? '🤔' : '✅')
    const body = statusText(p).split('\n').slice(1).join('\n')
    return m.reply(`꒰ ✰ ꒱ *CDM · aniDL* ⸙͎\n┊ ↳ ${r.icon} ${r.text}\n${body}\n╰─► ༉‧₊˚✧`)
  }

  if (sub === 'status' || sub === 'list' || sub === 'info') {
    return m.reply(statusText(p))
  }

  // ── Subir ───────────────────────────────────────────────
  const url = (text || '').match(/https?:\/\/\S+\.wvd(?:\?\S*)?/i)?.[0]
  const quotedName = String(m.quoted?.filename || m.quoted?.file?.name || '').toLowerCase()
  const quotedIsWvd =
    quotedName.endsWith('.wvd') ||
    /wvd|octet-stream/.test(String(m.quoted?.mimetype || '')) ||
    Boolean(m.quoted?.documentMessage)

  // Aunque no anuncien el tipo, si hay algo citado y descargable lo intentamos y validamos después.
  const canDownloadQuoted =
    Boolean(m.quoted) &&
    (typeof m.quoted.download === 'function' || typeof conn?.downloadMediaMessage === 'function')

  if (!url && !quotedIsWvd && !canDownloadQuoted) {
    return m.reply(
      `꒰ ✰ ꒱ *Gestor de CDM · aniDL* ⸙͎\n` +
        `┊ ↳ Subir › responde a un *.wvd* o \`${usedPrefix}cdm <url>\`\n` +
        `┊ ↳ Revocar › \`${usedPrefix}revokecdm\`\n` +
        `┊ ↳ Estado › \`${usedPrefix}cdm status\`\n` +
        '╰─► ༉‧₊˚✧'
    )
  }

  await m.react?.('⏳')
  let buf = null
  let name = quotedName || 'device.wvd'
  try {
    buf = url ? await fetchFromUrl(conn, url) : await downloadQuoted(m, conn)
    if (url) name = path.basename(new URL(url).pathname) || name
  } catch (e) {
    await m.react?.('❌')
    return m.reply(`❌ No pude obtener el archivo: ${e.message}`)
  }

  if (!buf) {
    await m.react?.('❌')
    return m.reply('❌ No pude descargar el archivo. Responde al documento o pasa una URL directa.')
  }

  const problem = validateWvd(buf)
  if (problem) {
    await m.react?.('❌')
    return m.reply(`❌ ${problem}`)
  }

  ensureDirs(p)
  const prev = fs.existsSync(p.active) ? fs.readFileSync(p.active) : null
  if (prev) {
    fs.writeFileSync(path.join(p.store, `prev-${stamp()}.wvd`), prev)
    // Conserva solo las 10 anteriores más recientes.
    for (const old of previousList(p).slice(0, -10)) fs.rmSync(path.join(p.store, old), { force: true })
    syncBackup(p, previousList(p))
  }
  const tmp = `${p.active}.tmp`
  fs.writeFileSync(tmp, buf)
  fs.rmSync(p.active, { force: true })
  fs.renameSync(tmp, p.active)
  fs.chmodSync(p.active, 0o600)

  await m.react?.('✅')
  return m.reply(
    `꒰ ✰ ꒱ *CDM instalada* ♡\n` +
      `┊ೃ ⇢ Archivo › \`${name}\`\n` +
      `┊ೃ ⇢ SHA-256 › \`${shortSha(buf)}\`\n` +
      `┊ೃ ⇢ Tamaño › ${fmtBytes(buf.length)}\n` +
      `┊ೃ ⇢ Ruta › \`${p.active}\`\n` +
      (prev ? '┊ೃ ⇢ Respaldada la anterior ✓\n' : '') +
      `╰─► Prueba con \`${usedPrefix}cdm status\` o lanza una descarga.`
  )
}

handler.help = ['cdm', 'cdm <url>', 'cdm status', 'revokecdm']
handler.tags = ['anime', 'owner']
handler.command = /^(cdm|revokecdm|cdmrevoke)$/i
handler.owner = true

export default handler
