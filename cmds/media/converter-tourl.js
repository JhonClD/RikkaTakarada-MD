import { uploadWithFallback, uploadToServiceByIndex, uploadToRcloneDrive, SERVICES } from '../../src/libraries/uploadFile.js'
import { fileTypeFromBuffer } from 'file-type'

const bar = (pct, done, total) => {
  const cells = 13
  const exact = (pct / 100) * cells
  const filled = Math.floor(exact)
  const partial = exact - filled >= 0.5 && filled < cells ? '▨' : ''
  const empty = cells - filled - (partial ? 1 : 0)
  const line = `[${'■'.repeat(filled)}${partial}${'□'.repeat(empty)}] ${pct.toFixed(2)}%`
  return done && total ? `${line}\n┠ Processed: ${done} of ${total}` : line
}

const handler = async (m, { conn, text, usedPrefix, command }) => {
  const q = m.quoted ? m.quoted : m
  let buffer
  let mime = (q.msg || q).mimetype || ''
  let originalName = (q.msg || q).fileName || ''

  const numMatch = command.match(/(\d+)$/) || (text || '').trim().match(/^(\d+)$/)
  const serviceIndex = numMatch ? parseInt(numMatch[1]) - 1 : null
  const isListCmd = /^(tourllist|urllist)$/i.test(command) || /^list$/i.test((text || '').trim())

  if (isListCmd) {
    const lista = SERVICES.map((s, i) =>
      `  *${i + 1}.* ${s.name} → \`${usedPrefix}tourl ${i + 1}\``
    ).join('\n')
    return m.reply(
      `✧˚ ༘ ⋆｡˚ *SERVIDORES DISPONIBLES*\n\n${lista}\n\n` +
      `˗ˏˋ Sin número = auto (fallback) ˎˊ˗`
    )
  }

  if (serviceIndex !== null && (serviceIndex < 0 || serviceIndex >= SERVICES.length)) {
    const max = SERVICES.length
    return m.reply(`❌ Servidor inválido. Usa del 1 al ${max}.\nVer lista: ${usedPrefix}tourl list`)
  }

  if (text && !/^\d+$/.test(text.trim())) {
    buffer = Buffer.from(text, 'utf-8')
    mime = 'text/plain'
  } else if (!mime || mime === 'text/plain' || !/image|video|audio|sticker|document/.test(mime)) {
    const content = q.text || q.caption || (q.msg && (q.msg.text || q.msg.caption)) || ''
    if (content) {
      buffer = Buffer.from(content, 'utf-8')
      mime = 'text/plain'
    }
  }

  const isDrive = serviceIndex === 10
  let statusKey = null
  let lastPct = -1
  let lastEdit = 0
  const editStatus = async (txt) => {
    if (!statusKey) return
    await conn.sendMessage(m.chat, { text: txt, edit: statusKey }, { quoted: m }).catch(() => {})
  }
  if (isDrive) {
    try { ({ key: statusKey } = await m.reply(`✧˚ ༘ ⋆｡˚ *Rclone Drive*\n⬇️ Descargando de WhatsApp...\n${bar(0)}`)) } catch { }
  }

  if (!buffer) {
    buffer = await q.download?.().catch(() => null)
  }

  if (!buffer || buffer.length === 0) {
    if (statusKey) await editStatus('❌ No se encontró contenido.')
    throw '❌ No se encontró contenido.'
  }

  const serverLabel = serviceIndex !== null
    ? `al servidor *${SERVICES[serviceIndex].name}*`
    : `(auto fallback)`

  if (isDrive) {
    await editStatus(`✧˚ ༘ ⋆｡˚ *Rclone Drive*\n⬇️ Descargado de WhatsApp ✓\n⬆️ Subiendo a Drive...\n${bar(0)}`)
  } else {
    try { ({ key: statusKey } = await m.reply(`✧˚ ༘ ⋆｡˚ Subiendo ${serverLabel}...`)) } catch { }
  }

  const safeSend = async (payload) => {
    try {
      if (statusKey) {
        await conn.sendMessage(m.chat, { ...payload, edit: statusKey }, { quoted: m })
      } else {
        await conn.sendMessage(m.chat, payload, { quoted: m })
      }
    } catch (sendErr) {
      console.log(`⚠️ [tourl] No se pudo enviar resultado: ${sendErr?.message}`)
    }
  }

  try {
    let result
    if (isDrive) {
      const ft = await fileTypeFromBuffer(buffer)
      const ext = ft?.ext || 'txt'
      const finalMime = ft?.mime || mime || 'text/plain'
      const url = await uploadToRcloneDrive(buffer, ext, finalMime, (pct, done, total) => {
        const now = Date.now()
        if (pct === lastPct || (pct < 100 && now - lastEdit < 3000)) return
        lastPct = pct
        lastEdit = now
        editStatus(`✧˚ ༘ ⋆｡˚ *Rclone Drive*\n⬇️ Descargado de WhatsApp ✓\n⬆️ Subiendo a Drive...\n${bar(pct, done, total)}`)
      })
      result = { url, service: 'Rclone Drive', finalMime, finalExt: ext }
    } else {
      result = serviceIndex !== null
        ? await uploadToServiceByIndex(buffer, serviceIndex, 'txt', mime)
        : await uploadWithFallback(buffer, 'txt', mime)
    }

    const { url: link, service, finalMime, finalExt } = result

    const urlObj = (() => { try { return new URL(link) } catch { return null } })()
    const displayFileName = originalName || urlObj?.pathname?.split('/').pop() || `file_${Date.now()}.${finalExt}`

    const pesoTxt = buffer.length >= 1024 * 1024
      ? `${(buffer.length / 1024 / 1024).toFixed(2)} MB`
      : `${(buffer.length / 1024).toFixed(1)} KB`

    await safeSend({
      text: `ִֶָ𓂃 ࣪˖ ִֶָ *FILE UPLOADED* ִֶָ𓂃 ࣪˖ ִֶָ\n\n` +
            `⭑ ₊ ⭒ *NAME* ꩜ \`${displayFileName}\`\n` +
            `⭑ ₊ ⭒ *SIZE* ꩜ \`${pesoTxt}\`\n` +
            `⭑ ₊ ⭒ *TYPE* ꩜ \`${finalMime}\`\n` +
            `⭑ ₊ ⭒ *SERVER* ꩜ \`${service}\`\n\n` +
            `˗ˏˋ ꒰ ✉︎ ꒱ ˎˊ˗ *URL*\n` +
            `${link}\n\n` +
            `✧˚ ༘ ⋆｡˚ 𖥔 ࣪˖`
    })
  } catch (e) {
    await safeSend({ text: `❌ Error: ${e?.message || e}` })
  }
}

handler.help = ['tourl', 'tourl [1-11]', 'tourl list']
handler.tags = ['converter']
handler.command = /^(upload|uploader|tourl\d*|tourllist|urllist)$/i

export default handler
      
