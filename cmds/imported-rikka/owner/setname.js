import db from "../../../lib/system/database.js";

const handler = async (m, { conn, args, isOwner, usedPrefix, command }) => {
  if (!isOwner) return m.reply('꒰ ✗ ꒱ Solo el *owner* puede usar este comando.');

  const rawId = conn.user?.id || '';
  const botJid = rawId ? rawId.split(':')[0].split('@')[0] + '@s.whatsapp.net' : '';
  const value = args.join(' ').trim();

  if (command === 'resetname' || value.toLowerCase() === 'reset') {
    const defaultShort = '܁ᴍ፝֟ıηͨσ‍ͥяͩυ';
    const defaultLong  = 'ᖇɩƙƙᥲ Ʈᥲƙᥲɾᥲᑯᥲ°ᙖOƮ';
    // undefined = campo borrado (JSON lo omite al guardar)
    db.updateSettings(botJid, 'namebot', undefined);
    db.updateSettings(botJid, 'botname', undefined);
    return m.reply(
      `꒰ ✰ ꒱ *Nombre restaurado* ♡\n` +
      `┊ೃ ⇢ Corto › *${defaultShort}*\n` +
      `┊ೃ ⇢ Largo › *${defaultLong}*\n` +
      `╰─► ༉‧₊˚✧`
    );
  }

  if (!value) return m.reply(
    `꒰ ✰ ꒱ *Set Name* ⸙͎\n` +
    `┊ ↳ Uso: *${usedPrefix + command} Corto / Nombre Largo*\n` +
    `┊ ↳ Reset: *${usedPrefix}resetname*\n` +
    `╰─► Ejemplo: *${usedPrefix + command} Rikka / Rikka Takarada*`
  );

  const formatted = value.replace(/\s*\/\s*/g, '/');
  let [short, long] = formatted.includes('/') ? formatted.split('/') : [value, value];

  if (!short || !long) return m.reply('꒰ ✗ ꒱ Usa el formato: *Nombre Corto / Nombre Largo*');
  if (/\s/.test(short.trim())) return m.reply('꒰ ✗ ꒱ El nombre corto no puede contener espacios.');

  db.updateSettings(botJid, 'namebot', short.trim());
  db.updateSettings(botJid, 'botname', long.trim());

  return m.reply(
    `꒰ ✰ ꒱ *Nombre actualizado* ♡\n` +
    `┊ೃ ⇢ Corto › *${short.trim()}*\n` +
    `┊ೃ ⇢ Largo › *${long.trim()}*\n` +
    `╰─► ༉‧₊˚✧`
  );
};

handler.help = ['setname <corto / largo>', 'resetname'];
handler.tags = ['owner'];
handler.command = ['setbotname', 'setname', 'resetname'];
handler.owner = true;

export default handler;
