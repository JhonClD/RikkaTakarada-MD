import { fileTypeFromBuffer } from 'file-type'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { uploadToRcloneDrive } from '../../src/libraries/uploadFile.js'

const execFileAsync = promisify(execFile)
const BIN = () => process.env.RCLONE_BIN || 'rclone'
const REMOTE = () => (process.env.RCLONE_REMOTE || 'gdrive').replace(/:$/, '')
const MAX_DL = 1900 * 1024 * 1024

async function rclone(args, timeout = 600_000) {
  const { stdout } = await execFileAsync(BIN(), args, { timeout, maxBuffer: 16 * 1024 * 1024 })
  return stdout
}

function cleanPath(p) {
  return String(p || '').trim().replace(/^\/+/, '').replace(/\.\.+/g, '.')
}

const handler = async (m, { conn, text, usedPrefix, isOwner }) => {
  const raw = (text || '').trim()
  const sub = raw.split(/\s+/)[0]?.toLowerCase()
  const rest = raw.slice(sub?.length || 0).trim()

  if (sub === 'list' || sub === 'ls') {
    if (!isOwner) return m.reply('⛔ Solo el *owner* puede ver el Drive.')
    const dir = cleanPath(rest)
    try {
      const out = await rclone(['lsf', `${REMOTE()}:${dir}`, '--max-depth', '1'], 60_000)
      const items = out.trim().split('\n').filter(Boolean).slice(0, 50)
      if (!items.length) return m.reply('✧˚ ༘ ⋆｡˚ Drive vacío ahí.')
      global.__rcloneLastList = global.__rcloneLastList || {}
      global.__rcloneLastList[m.chat] = { dir, items }
      return m.reply(
        `✧˚ ༘ ⋆｡˚ *DRIVE* ${dir ? `\`${dir}\`` : '(raíz)'}\n\n` +
        items.map((i, n) => `*${n + 1}.* ${i}`).join('\n') +
        `\n\n> ${usedPrefix}rclone dl <número>`
      )
    } catch (e) {
      return m.reply(`❌ Error: ${String(e?.stderr || e?.message || e).trim().split('\n').pop()}`)
    }
  }

  if (sub === 'dl' || sub === 'download' || sub === 'get') {
    if (!isOwner) return m.reply('⛔ Solo el *owner* puede descargar del Drive.')
    let remotePath = cleanPath(rest)
    if (/^\d+$/.test(remotePath)) {
      const last = global.__rcloneLastList?.[m.chat]
      const item = last?.items?.[parseInt(remotePath) - 1]
      if (!item) return m.reply(`Primero lista con ${usedPrefix}rclone list`)
      remotePath = cleanPath(last.dir ? `${last.dir}/${item}` : item)
    }
    if (!remotePath) return m.reply(`> ${usedPrefix}rclone dl <número>`)
    const fileName = path.basename(remotePath)
    let statusKey = null
    try { ({ key: statusKey } = await m.reply(`✧˚ ༘ ⋆｡˚ Descargando *${fileName}* de Drive...`)) } catch { }
    const dir = await mkdtemp(path.join(tmpdir(), 'rikka-rclone-dl-'))
    const localPath = path.join(dir, fileName)
    try {
      const info = JSON.parse(await rclone(['lsjson', '--stat', `${REMOTE()}:${remotePath.replace(/\/$/, '')}`], 60_000))
      const entry = Array.isArray(info) ? info[0] : info
      if (!entry) throw new Error('No existe')
      if (entry.IsDir) {
        const dirPath = remotePath.replace(/\/$/, '')
        const out = await rclone(['lsf', `${REMOTE()}:${dirPath}`, '--max-depth', '1'], 60_000)
        const items = out.trim().split('\n').filter(Boolean).slice(0, 50)
        global.__rcloneLastList = global.__rcloneLastList || {}
        global.__rcloneLastList[m.chat] = { dir: dirPath, items }
        const msg = `✧˚ ༘ ⋆｡˚ *DRIVE* \`${dirPath}\`\n\n` +
          (items.length ? items.map((i, n) => `*${n + 1}.* ${i}`).join('\n') : 'Vacía.') +
          `\n\n> ${usedPrefix}rclone dl <número>`
        if (statusKey) await conn.sendMessage(m.chat, { text: msg, edit: statusKey }, { quoted: m })
        else await m.reply(msg)
        return
      }
      if (entry.Size > MAX_DL) throw new Error('Pesa más de 1,9 GB')
      await rclone(['copyto', `${REMOTE()}:${remotePath}`, localPath])
      const st = await stat(localPath)
      const buffer = await readFile(localPath)
      const ft = await fileTypeFromBuffer(buffer)
      await conn.sendMessage(m.chat, {
        document: buffer,
        fileName,
        mimetype: ft?.mime || entry.MimeType || 'application/octet-stream',
        caption: `⭑ ₊ ⭒ *${fileName}* ꩜ \`${(st.size / 1024 / 1024).toFixed(2)} MB\``
      }, { quoted: m })
      if (statusKey) await conn.sendMessage(m.chat, { delete: statusKey }).catch(() => {})
    } catch (e) {
      const msg = `❌ Error: ${String(e?.stderr || e?.message || e).trim().split('\n').pop()}`
      if (statusKey) await conn.sendMessage(m.chat, { text: msg, edit: statusKey }, { quoted: m }).catch(() => m.reply(msg))
      else await m.reply(msg)
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
    return
  }

  const q = m.quoted ? m.quoted : m
  let buffer
  let mime = (q.msg || q).mimetype || ''
  const originalName = (q.msg || q).fileName || ''

  if (text) {
    buffer = Buffer.from(text, 'utf-8')
    mime = 'text/plain'
  } else if (!mime || mime === 'text/plain' || !/image|video|audio|sticker|document/.test(mime)) {
    const content = q.text || q.caption || (q.msg && (q.msg.text || q.msg.caption)) || ''
    if (content) {
      buffer = Buffer.from(content, 'utf-8')
      mime = 'text/plain'
    }
  }

  if (!buffer) buffer = await q.download?.().catch(() => null)
  if (!buffer || buffer.length === 0) throw '❌ No se encontró contenido.'

  let statusKey = null
  try { ({ key: statusKey } = await m.reply('✧˚ ༘ ⋆｡˚ Subiendo a *Google Drive*...')) } catch { }

  const safeSend = async (payload) => {
    try {
      if (statusKey) await conn.sendMessage(m.chat, { ...payload, edit: statusKey }, { quoted: m })
      else await conn.sendMessage(m.chat, payload, { quoted: m })
    } catch (e) {
      console.log(`⚠️ [rclone] No se pudo enviar resultado: ${e?.message}`)
    }
  }

  try {
    const ft = await fileTypeFromBuffer(buffer)
    const ext = ft?.ext || (mime === 'text/plain' ? 'txt' : 'bin')
    const finalMime = ft?.mime || mime || 'application/octet-stream'
    const link = await uploadToRcloneDrive(buffer, ext, finalMime)
    const pesoTxt = buffer.length >= 1024 * 1024
      ? `${(buffer.length / 1024 / 1024).toFixed(2)} MB`
      : `${(buffer.length / 1024).toFixed(1)} KB`
    await safeSend({
      text: `ִֶָ𓂃 ࣪˖ ִֶָ *FILE UPLOADED* ִֶָ𓂃 ࣪˖ ִֶָ\n\n` +
            `⭑ ₊ ⭒ *NAME* ꩜ \`${originalName || `file.${ext}`}\`\n` +
            `⭑ ₊ ⭒ *SIZE* ꩜ \`${pesoTxt}\`\n` +
            `⭑ ₊ ⭒ *TYPE* ꩜ \`${finalMime}\`\n` +
            `⭑ ₊ ⭒ *SERVER* ꩜ \`Rclone Drive\`\n\n` +
            `˗ˏˋ ꒰ ✉︎ ꒱ ˎˊ˗ *URL*\n${link}\n\n✧˚ ༘ ⋆｡˚ 𖥔 ࣪˖`
    })
  } catch (e) {
    await safeSend({ text: `❌ Error: ${e?.message || e}` })
  }
}

handler.help = ['rclone', 'rclone list', 'rclone dl <ruta>']
handler.tags = ['converter']
handler.command = /^(rclone|drive)$/i

export default handler
