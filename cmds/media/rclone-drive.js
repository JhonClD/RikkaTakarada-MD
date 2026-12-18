import { fileTypeFromBuffer } from 'file-type'
import { uploadToRcloneDrive } from '../../src/libraries/uploadFile.js'

const handler = async (m, { conn, text }) => {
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

handler.help = ['rclone', 'drive']
handler.tags = ['converter']
handler.command = /^(rclone|drive)$/i

export default handler
