'use strict';

/**
 * Поиск сервера, на котором сейчас играет владелец.
 *
 * Задача: «я захожу на любой сервер — Бульба заходит на тот же». Своего способа
 * узнать это извне у бота нет (кроме пинга серверов), поэтому он проверяет
 * список серверов, которые вы сохранили (профили + ownerWatch.servers), и
 * смотрит, виден ли ник владельца в списке игроков.
 *
 * Minecraft-пинг отдаёт до 12 ников в поле sample. Если сервер его скрывает,
 * проверить нельзя — об этом честно пишем (verified: false), а не гадаем.
 *
 * Только чистые функции + один таймер: их удобно проверять тестами
 * (scripts/self-test.js подставляет фейковый ping).
 */

const DEFAULT_PORT = 25565;
const DEFAULT_INTERVAL_MS = 60000;

/** Приводит запись вида "host:port", {host,port,name} к одному виду. */
function normalizeServerEntry(entry, defaultPort = DEFAULT_PORT) {
  if (!entry) return null;
  let host = '';
  let port = null;
  let name = null;
  if (typeof entry === 'string') {
    const text = entry.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    if (!text) return null;
    const bracket = text.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (bracket) {
      host = bracket[1];
      port = bracket[2] ? Number(bracket[2]) : null;
    } else {
      const idx = text.lastIndexOf(':');
      if (idx > 0 && text.indexOf(':') === idx && /^\d+$/.test(text.slice(idx + 1))) {
        host = text.slice(0, idx);
        port = Number(text.slice(idx + 1));
      } else {
        host = text;
      }
    }
  } else if (typeof entry === 'object') {
    host = String(entry.host || entry.server || '').trim();
    port = entry.port == null ? null : Number(entry.port);
    name = entry.name ? String(entry.name).trim() : null;
    if (!host && entry.server) {
      // «host:port» одной строкой внутри объекта
      const parsed = normalizeServerEntry(String(entry.server), defaultPort);
      if (parsed) return name ? { ...parsed, name } : parsed;
    }
  }
  host = String(host || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!host || /\s/.test(host)) return null;
  if (port == null) port = Number(defaultPort);
  if (!Number.isFinite(port) || port < 1 || port > 65535) return null;
  return { host, port: Math.floor(port), name: name || null };
}

/** Список серверов для проверки: текущие настройки + профили + ownerWatch.servers. */
function collectServers({ config = {}, profiles = [], extra = [] } = {}) {
  const out = [];
  const seen = new Set();
  const add = (entry, source) => {
    const server = normalizeServerEntry(entry, config.port || DEFAULT_PORT);
    if (!server) return;
    const key = serverKey(server);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ ...server, id: `${server.host}:${server.port}`, key, source });
  };
  if (config.host) add({ host: config.host, port: config.port, name: 'текущий' }, 'config');
  for (const profile of profiles) add(profile, 'профиль');
  for (const entry of extra) add(entry, 'список наблюдения');
  return out;
}

/** Ники из ответа пинга (sample), без цветовых кодов. */
function pingNames(players) {
  if (!players) return [];
  const sample = Array.isArray(players.sample) ? players.sample : [];
  return sample
    .map((item) => String((item && item.name) || '').replace(/§./g, '').trim())
    .filter(Boolean);
}

/** Есть ли ник в списке (без учёта регистра). */
function ownerInList(names, owner) {
  const wanted = String(owner == null ? '' : owner).trim().toLowerCase();
  if (!wanted) return false;
  return (names || []).some((name) => name.toLowerCase() === wanted);
}

/**
 * Ключ хоста: localhost, 127.0.0.1, 0.0.0.0 и ::1 — один и тот же сервер.
 * Без этого бот «переезжал» с 127.0.0.1:25565 на localhost:25565 (та же машина).
 */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '::']);

function hostKey(host) {
  const value = String(host == null ? '' : host).trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  return LOOPBACK_HOSTS.has(value) ? 'loopback' : value;
}

function serverKey(server) {
  if (!server) return '';
  return `${hostKey(server.host)}:${Number(server.port) || DEFAULT_PORT}`;
}

function sameServer(a, b) {
  if (!a || !b) return false;
  return serverKey(a) === serverKey(b);
}

/**
 * Пингует один сервер и говорит, есть ли там владелец.
 * ping — функция (host, port) → { players } (в бою это pingServer из minecraft.js).
 */
async function checkServer(server, { owner, ping, timeoutMs = 6000 } = {}) {
  const result = { server, up: false, online: null, max: null, names: [], hidden: false, hasOwner: false, verified: false, error: null };
  try {
    const info = await Promise.race([
      Promise.resolve(ping(server.host, server.port, timeoutMs)),
      new Promise((_, reject) => setTimeout(() => reject(new Error('таймаут пинга')), timeoutMs + 1500)),
    ]);
    result.up = true;
    const players = info && info.players ? info.players : null;
    if (players) {
      result.online = Number.isFinite(players.online) ? players.online : null;
      result.max = Number.isFinite(players.max) ? players.max : null;
      result.names = pingNames(players);
    }
    // Пустой список при online = 0 — это не «скрыт», а «никого нет»:
    // владельца там точно быть не может.
    const empty = result.online === 0;
    result.hidden = result.names.length === 0 && !empty;
    result.hasOwner = ownerInList(result.names, owner);
    result.verified = result.up && !result.hidden;
    return result;
  } catch (error) {
    result.error = error && error.message ? error.message : String(error);
    return result;
  }
}

/**
 * Ищет сервер, где сейчас владелец.
 * Возвращает { found, server, checked, hidden, offline }.
 *   found — сервер с подтверждённым владельцем (или null);
 *   hidden — серверы, которые не показывают список игроков (проверить нельзя).
 */
async function findOwnerServer({ servers = [], owner, ping, timeoutMs = 6000, concurrency = 4, skip = null } = {}) {
  const list = (servers || []).map((s) => normalizeServerEntry(s)).filter(Boolean);
  const queue = [...list];
  const checked = [];
  const run = async () => {
    while (queue.length > 0) {
      const server = queue.shift();
      const result = await checkServer(server, { owner, ping, timeoutMs });
      checked.push(result);
    }
  };
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, list.length || 1)) }, run);
  await Promise.all(workers);
  const withOwner = checked.filter((r) => r.hasOwner);
  // Если владелец нашёлся на нескольких серверах — предпочтём не тот, с которого уходим.
  const preferred = withOwner.find((r) => !sameServer(r.server, skip)) || withOwner[0] || null;
  return {
    found: preferred ? preferred.server : null,
    candidate: preferred,
    checked,
    hidden: checked.filter((r) => r.up && r.hidden).map((r) => r.server),
    offline: checked.filter((r) => !r.up).map((r) => ({ server: r.server, error: r.error })),
  };
}

/**
 * Слежение: периодически проверяет список и вызывает onSwitch(server), когда
 * владелец оказывается на другом сервере.
 * Возвращает { stop, checkNow, last }.
 */
function watchOwner({
  servers = () => [],
  owner = () => null,
  current = () => null,
  ping,
  onSwitch,
  onCheck,
  intervalMs = DEFAULT_INTERVAL_MS,
  timeoutMs = 6000,
  logger = null,
  autoSwitch = true,
} = {}) {
  let timer = null;
  let stopped = false;
  let busy = false;
  const state = { last: null, lastSwitchAt: 0 };

  async function checkNow({ force = false } = {}) {
    if (stopped || busy) return null;
    const nick = typeof owner === 'function' ? owner() : owner;
    if (!nick) return null;
    busy = true;
    try {
      const list = typeof servers === 'function' ? servers() : servers;
      const where = typeof current === 'function' ? current() : current;
      const result = await findOwnerServer({ servers: list, owner: nick, ping, timeoutMs, skip: where });
      state.last = result;
      if (onCheck) {
        try {
          onCheck(result);
        } catch (error) {
          if (logger) logger.warn('Слежение за владельцем: %s', error.message);
        }
      }
      const target = result.found;
      if (!target) return result;
      const same = where && sameServer(target, where);
      const cooldown = Date.now() - state.lastSwitchAt < 60000;
      if (autoSwitch && !same && !cooldown) {
        state.lastSwitchAt = Date.now();
        if (logger) logger.info('Владелец %s на %s:%s — переезжаю', nick, target.host, target.port);
        if (onSwitch) await onSwitch(target, result);
      } else if (force && logger && same) {
        logger.info('Владелец %s уже здесь (%s:%s)', nick, target.host, target.port);
      }
      return result;
    } finally {
      busy = false;
    }
  }

  function start() {
    if (stopped || timer) return;
    timer = setInterval(() => {
      checkNow().catch((error) => {
        if (logger) logger.warn('Слежение за владельцем: %s', error.message);
      });
    }, Math.max(5000, Number(intervalMs) || DEFAULT_INTERVAL_MS));
    if (timer.unref) timer.unref();
  }

  function stop() {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { start, stop, checkNow, get last() { return state.last; } };
}

module.exports = {
  DEFAULT_INTERVAL_MS,
  hostKey,
  serverKey,
  normalizeServerEntry,
  collectServers,
  pingNames,
  ownerInList,
  sameServer,
  checkServer,
  findOwnerServer,
  watchOwner,
};
