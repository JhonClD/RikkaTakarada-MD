// Plugin IA: chatea con cualquier IA, con API o sin API.
//
// - Sin API (keyless), por prioridad: freeai (defecto), freellm (el de
//   /rikka), kilo, llm7 y pollinations. Si el defecto falla, /ia prueba
//   el resto de la cadena solo.
// - Con API: presets OpenAI-compatibles (OpenAI, Gemini, Groq, OpenRouter,
//   DeepSeek, xAI, Malibu) — solo falta poner la clave con /ia -key.
// - Cualquier otro servicio OpenAI-compatible: /ia -add nombre url modelo [clave].
//
// Las claves y los proveedores personalizados se guardan SOLO en el host,
// en database/ia-providers.json (nunca en el repo). También se puede poner
// la clave por variable de entorno: IA_<NOMBRE>_API_KEY (ej. IA_GROQ_API_KEY).
import fs from 'node:fs';
import path from 'node:path';
import axios from 'axios';
import { DATA_DIR } from '../../src/funcion/paths.js';
import { chatCompletion as freellmChat, stripThinkingTags } from '../../src/libraries/freellm.js';

const CONFIG_FILE = path.join(DATA_DIR, 'ia-providers.json');
const MAX_TOKENS = 2048;
const HISTORY_TTL_MS = 30 * 60 * 1000;
const MAX_HISTORY_TURNS = 6;
const MAX_SESSIONS = 200;
const WA_CHUNK_SIZE = 3_800;
const TYPING_REFRESH_MS = 8_000;
const REQUEST_TIMEOUT_MS = 120_000;

// Orden de prioridad de los sin API (probados en vivo 2026-12-11):
// freeai respondió en 2.4 s, kilo en 7.2 s, freellm tiene cola y límite diario.
export const KEYLESS_PRIORITY = ['freeai', 'freellm', 'kilo', 'llm7', 'pollinations'];

const DEFAULT_SYSTEM = [
  'Eres un asistente de IA útil y directo.',
  'Responde en el mismo idioma que el usuario (por defecto español).',
  'Explica claro y bien estructurado; usa pasos o ejemplos cuando ayuden.',
  'Usa formato compatible con WhatsApp: *negrita* con un solo asterisco, _cursiva_ con guiones bajos, listas simples. Evita tablas largas de Markdown.',
].join('\n');

/** Proveedores integrados. `keyless: true` = funciona sin clave. */
export const BUILTIN_PROVIDERS = {
  freellm: {
    label: 'APIsFreeLLM (sin API)',
    baseUrl: 'https://api.apisfreellm.com/v1',
    model: 'free-ai',
    keyless: true,
    engine: 'freellm', // usa la librería existente (cola 1 req/s)
  },
  pollinations: {
    label: 'Pollinations (sin API, límite diario por IP)',
    baseUrl: 'https://text.pollinations.ai',
    model: 'openai',
    keyless: true,
    engine: 'pollinations',
  },
  kilo: {
    label: 'Kilo (sin API, modelos gratis)',
    baseUrl: 'https://api.kilo.ai/api/gateway',
    model: 'kilo-auto/free',
    keyless: true,
  },
  freeai: {
    label: 'Free.ai (sin API, Qwen)',
    baseUrl: 'https://api.free.ai/v1',
    model: 'qwen7b',
    keyless: true,
  },
  llm7: {
    label: 'LLM7 (sin API, cuota por IP)',
    baseUrl: 'https://api.llm7.io/v1',
    model: 'gpt-oss:20b',
    keyless: true,
    apiKey: 'unused', // LLM7 pide un Bearer cualquiera en modo anónimo
  },
  openai: {
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
  },
  gemini: {
    label: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-2.5-flash',
  },
  groq: {
    label: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'llama-3.3-70b-versatile',
  },
  openrouter: {
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'meta-llama/llama-3.3-70b-instruct:free',
  },
  deepseek: {
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
  },
  xai: {
    label: 'xAI Grok',
    baseUrl: 'https://api.x.ai/v1',
    model: 'grok-3-mini',
  },
  malibu: {
    label: 'Malibu (sin censura, 1M tokens gratis/día)',
    baseUrl: 'https://api.malibu.tech/v1',
    model: 'zai-org/glm-5.3-flash-uncensored',
  },
};

// ─── Configuración guardada en el host ──────────────────────────────────────

let configCache = null;
let configMtimeMs = 0;

function loadConfig() {
  try {
    const stat = fs.statSync(CONFIG_FILE);
    if (configCache && stat.mtimeMs === configMtimeMs) return configCache;
    const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    configCache = {
      providers: (parsed && typeof parsed.providers === 'object' && parsed.providers) || {},
      defaultProvider: typeof parsed?.defaultProvider === 'string' ? parsed.defaultProvider : 'freeai',
      defaultModel: typeof parsed?.defaultModel === 'string' ? parsed.defaultModel : '',
    };
    configMtimeMs = stat.mtimeMs;
  } catch {
    configCache = { providers: {}, defaultProvider: 'freeai', defaultModel: '' };
    configMtimeMs = 0;
  }
  return configCache;
}

function saveConfig(config) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${CONFIG_FILE}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_FILE);
  configCache = config;
  try { configMtimeMs = fs.statSync(CONFIG_FILE).mtimeMs; } catch { configMtimeMs = 0; }
}

function envKeyFor(name) {
  return process.env[`IA_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`] || '';
}

/**
 * Resuelve un proveedor por nombre: integrado o personalizado, con la clave
 * de la configuración guardada o de la variable de entorno.
 * Devuelve null si no existe.
 */
export function resolveProvider(name, config = loadConfig()) {
  const key = String(name || '').trim().toLowerCase();
  if (!key) return null;
  const builtin = BUILTIN_PROVIDERS[key];
  const custom = config.providers[key];
  if (!builtin && !custom) return null;
  const merged = { ...(builtin || {}), ...(custom || {}), name: key };
  merged.apiKey = custom?.apiKey || envKeyFor(key) || builtin?.apiKey || '';
  merged.keyless = Boolean(merged.keyless);
  merged.engine = merged.engine || 'openai';
  return merged;
}

export function listProviders(config = loadConfig()) {
  const names = new Set([...Object.keys(BUILTIN_PROVIDERS), ...Object.keys(config.providers)]);
  return [...names].map((name) => resolveProvider(name, config)).filter(Boolean);
}

// ─── Sesiones (historial + elección por chat/usuario) ───────────────────────

const sessions = new Map();

function sessionKey(m) {
  return `${m.chat || ''}:${m.sender || ''}`;
}

function getSession(key) {
  const now = Date.now();
  const entry = sessions.get(key);
  if (!entry || now - entry.updatedAt > HISTORY_TTL_MS) {
    sessions.delete(key);
    return { messages: [], provider: '', model: '', system: '', updatedAt: now };
  }
  return entry;
}

function saveSession(key, entry) {
  const now = Date.now();
  for (const [k, v] of sessions) {
    if (now - v.updatedAt > HISTORY_TTL_MS) sessions.delete(k);
  }
  while (sessions.size >= MAX_SESSIONS && !sessions.has(key)) {
    const oldest = sessions.keys().next().value;
    if (oldest === undefined) break;
    sessions.delete(oldest);
  }
  entry.updatedAt = now;
  entry.messages = entry.messages.slice(-(MAX_HISTORY_TURNS * 2));
  sessions.set(key, entry);
}

// ─── Motor de chat ──────────────────────────────────────────────────────────

/** Arma la petición OpenAI-compatible (para poder probarla sin red). */
export function buildChatRequest(provider, model, messages) {
  const base = String(provider.baseUrl || '').replace(/\/+$/, '');
  const url = provider.engine === 'pollinations'
    ? `${base}/openai`
    : `${base}/chat/completions`;
  const headers = { 'Content-Type': 'application/json' };
  if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
  return {
    url,
    headers,
    body: { model, messages, max_tokens: MAX_TOKENS, temperature: 0.7 },
  };
}

async function openAiChat(provider, model, messages) {
  const { url, headers, body } = buildChatRequest(provider, model, messages);
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const { status, data } = await axios.post(url, body, {
        headers,
        timeout: REQUEST_TIMEOUT_MS,
        validateStatus: () => true,
      });
      const apiError = data?.error?.message || (typeof data?.error === 'string' ? data.error : null);
      if (status >= 200 && status < 300) {
        const content = data?.choices?.[0]?.message?.content;
        if (typeof content === 'string' && content.trim()) return content.trim();
        // Pollinations a veces responde texto plano en vez de JSON.
        if (typeof data === 'string' && data.trim()) return data.trim();
        throw new Error(apiError || 'La IA respondió sin contenido.');
      }
      if (status === 401 || status === 403) {
        throw new Error(`La clave de ${provider.name} fue rechazada (HTTP ${status}). Revisa la clave con /ia -key.`);
      }
      if (status === 429) {
        throw new Error(`Límite de peticiones en ${provider.name} (HTTP 429). Espera un poco o cambia con /ia -use.`);
      }
      const retryable = status === 502 || status === 503 || status === 504;
      if (retryable && attempt < 3) {
        await new Promise((r) => setTimeout(r, 2_000 * attempt));
        continue;
      }
      throw new Error(apiError || `${provider.name} devolvió HTTP ${status}.`);
    } catch (error) {
      lastError = error;
      const network = ['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EAI_AGAIN'].includes(error?.code);
      if (network && attempt < 3) {
        await new Promise((r) => setTimeout(r, 2_000 * attempt));
        continue;
      }
      throw error;
    }
  }
  throw lastError || new Error('No se pudo obtener respuesta de la IA.');
}

async function askAi(provider, model, messages) {
  if (provider.engine === 'freellm') {
    return freellmChat(messages, { maxTokens: MAX_TOKENS, temperature: 0.7 });
  }
  return openAiChat(provider, model, messages);
}

// ─── Formato WhatsApp ───────────────────────────────────────────────────────

function formatForWhatsApp(raw) {
  let cleaned = stripThinkingTags(raw);
  const blocks = [];
  cleaned = cleaned.replace(/```[\s\S]*?```/g, (block) => {
    const token = `\x00CODE${blocks.length}\x00`;
    blocks.push(block);
    return token;
  });
  cleaned = cleaned
    .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
    .replace(/\*\*(.+?)\*\*/g, '*$1*');
  for (let i = 0; i < blocks.length; i += 1) {
    cleaned = cleaned.replace(`\x00CODE${i}\x00`, () => blocks[i]);
  }
  return cleaned.trim();
}

function splitForWhatsApp(text, limit = WA_CHUNK_SIZE) {
  if (text.length <= limit) return [text];
  const parts = [];
  let remaining = text;
  while (remaining.length > limit) {
    let cut = remaining.lastIndexOf('\n\n', limit);
    if (cut < limit * 0.4) cut = remaining.lastIndexOf('\n', limit);
    if (cut < limit * 0.4) cut = remaining.lastIndexOf(' ', limit);
    if (cut < limit * 0.4) cut = limit;
    parts.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) parts.push(remaining);
  return parts;
}

function startTyping(conn, chatId) {
  const send = (state) => conn.sendPresenceUpdate?.(state, chatId)?.catch?.(() => {});
  send('composing');
  const timer = setInterval(() => send('composing'), TYPING_REFRESH_MS);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    return send('paused');
  };
}

// ─── Comandos de gestión ────────────────────────────────────────────────────

function helpText(usedPrefix, command) {
  const p = usedPrefix + command;
  return [
    '*🤖 IA — cualquier IA, con API o sin API*',
    '',
    `*${p} <pregunta>* — chatear (recuerda la charla)`,
    `*${p} reset* — olvidar la charla`,
    `*${p} -list* — proveedores disponibles`,
    `*${p} -use <proveedor> [modelo]* — elegir IA para ti`,
    `*${p} -system <texto>* — personalidad/instrucciones para ti`,
    '',
    '*Solo owner:*',
    `*${p} -key <proveedor> <clave>* — poner clave API (hazlo en privado)`,
    `*${p} -add <nombre> <url> <modelo> [clave]* — agregar cualquier IA OpenAI-compatible`,
    `*${p} -del <nombre>* — quitar proveedor personalizado`,
    `*${p} -default <proveedor> [modelo]* — IA por defecto para todos`,
    '',
    `_Ej: ${p} -use groq_ · _${p} explícame qué es una API_`,
  ].join('\n');
}

function listText(config, session) {
  const lines = ['*🤖 Proveedores IA*', ''];
  for (const provider of listProviders(config)) {
    const estado = provider.keyless
      ? 'sin API ✅'
      : (provider.apiKey ? 'con clave ✅' : 'falta clave ❌');
    const marca = session.provider === provider.name ? ' ← el tuyo' : '';
    const defecto = config.defaultProvider === provider.name ? ' (defecto)' : '';
    lines.push(`• *${provider.name}* — ${provider.label || provider.name} · ${estado} · modelo: ${provider.model}${defecto}${marca}`);
  }
  lines.push('', 'Cambia con */ia -use <proveedor> [modelo]*');
  return lines.join('\n');
}

/** Separa subcomando y resto: "-use groq modelo" → { sub: 'use', rest: 'groq modelo' } */
export function parseIaArgs(text) {
  const input = String(text || '').trim();
  const match = input.match(/^-([a-z]+)\b\s*([\s\S]*)$/i);
  if (!match) return { sub: '', rest: input };
  return { sub: match[1].toLowerCase(), rest: match[2].trim() };
}

const handler = async (m, { conn, text, usedPrefix, command, isOwner }) => {
  const key = sessionKey(m);
  const session = getSession(key);
  const config = loadConfig();
  const input = (text || '').trim();
  const quotedText = (m.quoted?.text || m.quoted?.caption || '').trim();
  const { sub, rest } = parseIaArgs(input);
  const ownerOnly = () => m.reply('⛔ Solo el *owner* puede hacer eso.');

  if (/^(reset|limpiar|borrar|nuevo|clear)$/i.test(input)) {
    session.messages = [];
    saveSession(key, session);
    return m.reply('Listo, olvidé lo que estábamos hablando. ¿Qué necesitas?');
  }

  if (sub === 'help' || sub === 'ayuda' || (!input && !quotedText)) {
    return m.reply(helpText(usedPrefix, command));
  }

  if (sub === 'list' || sub === 'lista') {
    return m.reply(listText(config, session));
  }

  if (sub === 'use' || sub === 'usar') {
    const [name, ...modelParts] = rest.split(/\s+/).filter(Boolean);
    const provider = resolveProvider(name, config);
    if (!provider) {
      return m.reply(`No conozco el proveedor *${name || ''}*. Mira */ia -list*.`);
    }
    if (!provider.keyless && !provider.apiKey) {
      return m.reply(`*${provider.name}* necesita clave API y aún no tiene. El owner la pone con */ia -key ${provider.name} <clave>*.`);
    }
    session.provider = provider.name;
    session.model = modelParts.join(' ') || '';
    session.messages = [];
    saveSession(key, session);
    return m.reply(`Listo, ahora hablas con *${provider.name}* (${session.model || provider.model}). Charla reiniciada.`);
  }

  if (sub === 'system' || sub === 'sistema') {
    if (/^(reset|limpiar|borrar|default)$/i.test(rest)) {
      session.system = '';
      saveSession(key, session);
      return m.reply('Personalidad restablecida a la de defecto.');
    }
    if (!rest) return m.reply('Dime las instrucciones: */ia -system eres un pirata que explica todo con ejemplos del mar*');
    session.system = rest;
    session.messages = [];
    saveSession(key, session);
    return m.reply('Listo, nueva personalidad aplicada. Charla reiniciada.');
  }

  if (sub === 'key' || sub === 'clave') {
    if (!isOwner) return ownerOnly();
    const [name, apiKey] = rest.split(/\s+/).filter(Boolean);
    const provider = resolveProvider(name, config);
    if (!provider || !apiKey) {
      return m.reply('Uso: */ia -key <proveedor> <clave>* (en privado). Proveedores: */ia -list*');
    }
    config.providers[provider.name] = { ...(config.providers[provider.name] || {}), apiKey };
    saveConfig(config);
    return m.reply(`Clave guardada para *${provider.name}* en el host. Pruébalo con */ia -use ${provider.name}*.`);
  }

  if (sub === 'add' || sub === 'agregar') {
    if (!isOwner) return ownerOnly();
    const [name, baseUrl, model, apiKey] = rest.split(/\s+/).filter(Boolean);
    if (!name || !/^https?:\/\//i.test(baseUrl || '') || !model) {
      return m.reply('Uso: */ia -add <nombre> <url> <modelo> [clave]*\n_Ej: /ia -add mistral https://api.mistral.ai/v1 mistral-small-latest TU_CLAVE_');
    }
    const cleanName = name.toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (!cleanName) return m.reply('Nombre no válido, usa letras y números.');
    config.providers[cleanName] = {
      label: cleanName,
      baseUrl: baseUrl.replace(/\/+$/, ''),
      model,
      ...(apiKey ? { apiKey } : {}),
    };
    saveConfig(config);
    return m.reply(`Proveedor *${cleanName}* agregado (${model}). Úsalo con */ia -use ${cleanName}*.`);
  }

  if (sub === 'del' || sub === 'borrar') {
    if (!isOwner) return ownerOnly();
    const name = rest.split(/\s+/)[0]?.toLowerCase();
    if (!name || !config.providers[name]) {
      return m.reply('Solo se pueden quitar proveedores personalizados. Mira */ia -list*.');
    }
    delete config.providers[name];
    if (config.defaultProvider === name) {
      config.defaultProvider = 'freeai';
      config.defaultModel = '';
    }
    saveConfig(config);
    return m.reply(`Proveedor *${name}* eliminado.`);
  }

  if (sub === 'default' || sub === 'defecto') {
    if (!isOwner) return ownerOnly();
    const [name, ...modelParts] = rest.split(/\s+/).filter(Boolean);
    const provider = resolveProvider(name, config);
    if (!provider) return m.reply(`No conozco el proveedor *${name || ''}*. Mira */ia -list*.`);
    config.defaultProvider = provider.name;
    config.defaultModel = modelParts.join(' ') || '';
    saveConfig(config);
    return m.reply(`IA por defecto para todos: *${provider.name}* (${config.defaultModel || provider.model}).`);
  }

  if (sub) {
    return m.reply(`No entiendo *-${sub}*. Mira */ia -help*.`);
  }

  // ─── Chat ───
  const providerName = session.provider || config.defaultProvider || 'freeai';
  const provider = resolveProvider(providerName, config) || resolveProvider('freeai', config);
  const model = session.model
    || (provider.name === config.defaultProvider ? config.defaultModel : '')
    || provider.model;
  if (!provider.keyless && !provider.apiKey) {
    return m.reply(`*${provider.name}* necesita clave API y aún no tiene. Cambia con */ia -use freeai* o pide al owner que ponga la clave.`);
  }

  const userPrompt = quotedText
    ? (input
        ? `Mensaje citado:\n"""\n${quotedText}\n"""\n\nPetición: ${input}`
        : `Explica o responde a este mensaje:\n"""\n${quotedText}\n"""`)
    : input;

  const messages = [
    { role: 'system', content: session.system || DEFAULT_SYSTEM },
    ...session.messages,
    { role: 'user', content: userPrompt },
  ];

  const stopTyping = startTyping(conn, m.chat);
  try {
    let rawReply;
    let usedProvider = provider;
    try {
      rawReply = await askAi(provider, model, messages);
    } catch (firstError) {
      // Sin elección explícita y con proveedor sin API: probar el resto
      // de la cadena de prioridad antes de rendirse.
      if (session.provider || !provider.keyless) throw firstError;
      let lastError = firstError;
      for (const name of KEYLESS_PRIORITY) {
        if (name === provider.name) continue;
        const alt = resolveProvider(name, config);
        if (!alt) continue;
        try {
          rawReply = await askAi(alt, alt.model, messages);
          usedProvider = alt;
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (rawReply === undefined) throw lastError;
    }
    const reply = formatForWhatsApp(rawReply);
    if (!reply) throw new Error('La respuesta llegó vacía.');

    session.messages = [
      ...session.messages,
      { role: 'user', content: userPrompt },
      { role: 'assistant', content: rawReply },
    ];
    saveSession(key, session);

    const nota = usedProvider.name !== provider.name
      ? `\n\n_(${provider.name} falló, respondió ${usedProvider.name})_`
      : '';
    const chunks = splitForWhatsApp(reply + nota);
    for (let i = 0; i < chunks.length; i += 1) {
      await conn.sendMessage(
        m.chat,
        { text: chunks[i] },
        i === 0 ? { quoted: m } : undefined,
      );
    }
  } catch (error) {
    const reason = error?.message || 'Error desconocido';
    await conn.sendMessage(
      m.chat,
      { text: `Uy, *${provider.name}* falló…\n_${reason}_\n_Prueba otro con /ia -use <proveedor> (mira /ia -list)_` },
      { quoted: m },
    );
  } finally {
    await stopTyping();
  }
};

handler.help = ['ia <pregunta>', 'ia -list', 'ia -use <proveedor> [modelo]', 'ia reset'];
handler.tags = ['ai'];
handler.command = /^(ia|ai)$/i;

export default handler;
