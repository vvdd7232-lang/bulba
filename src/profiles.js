'use strict';

/**
 * Профили серверов: чтобы при запуске `start.bat` не вводить IP и порт каждый раз,
 * а выбрать из списка. Профили живут в config.json:
 *
 *   "profiles": [
 *     { "name": "Локальный", "host": "localhost", "port": 25565, "version": "1.21.11", "username": "bulba_king" },
 *     { "name": "Друзья",    "host": "192.168.1.50", "port": 25565, "version": "auto" }
 *   ],
 *   "lastProfile": "Локальный"
 *
 * Здесь только чистые функции — их легко проверить тестами, а меню и файл
 * трогает лаунчер (scripts/launch.js) и мастер профилей (scripts/servers.js).
 */

const DEFAULT_PORT = 25565;
const MAX_PROFILES = 30;
const MAX_NAME = 40;

/**
 * Разбирает адрес, как его пишут люди: «192.168.1.50», «192.168.1.50:25599»,
 * «play.example.com:25565», «[::1]:25565», «http://сервер/».
 * Возвращает { host, port } или null, если понять нельзя.
 */
function parseServerInput(input, fallbackPort = DEFAULT_PORT) {
  let text = String(input == null ? '' : input)
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  if (!text) return null;

  let host = text;
  let port = null;

  const bracket = text.match(/^\[([^\]]+)\](?::(\d+))?$/); // IPv6 в скобках
  if (bracket) {
    host = bracket[1];
    port = bracket[2] ? Number(bracket[2]) : null;
  } else {
    const first = text.indexOf(':');
    const last = text.lastIndexOf(':');
    if (first > 0 && first === last) {
      const maybePort = text.slice(last + 1);
      if (/^\d+$/.test(maybePort)) {
        host = text.slice(0, last);
        port = Number(maybePort);
      }
    }
  }

  host = host.trim().replace(/^\/+|\/+$/g, '');
  if (!host || /\s/.test(host)) return null;

  if (port == null) port = Number(fallbackPort);
  if (!Number.isFinite(port) || port < 1 || port > 65535) return null;
  return { host, port: Math.floor(port) };
}

/** Приводит запись профиля к одному виду; мусор отбрасывает (null). */
function normalizeProfile(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const parsed = raw.host ? null : parseServerInput(raw.server, raw.port);
  const host = String((raw.host || (parsed && parsed.host) || '')).trim();
  if (!host) return null;
  const portValue = Number(raw.port != null ? raw.port : parsed ? parsed.port : DEFAULT_PORT);
  const port = Number.isFinite(portValue) && portValue >= 1 && portValue <= 65535 ? Math.floor(portValue) : DEFAULT_PORT;
  const name = String(raw.name || '').trim().slice(0, MAX_NAME) || `${host}:${port}`;
  const version = raw.version ? String(raw.version).trim().slice(0, 20) : 'auto';
  const username = raw.username ? String(raw.username).trim().slice(0, 16) : null;
  return { name, host, port, version, username };
}

/** Читаемый вид для меню: «Друзья — 192.168.1.50:25565 (1.21.11)». */
function formatProfile(profile) {
  if (!profile) return '';
  const version = profile.version && profile.version !== 'auto' ? ` (${profile.version})` : '';
  return `${profile.name} — ${profile.host}:${profile.port}${version}`;
}

function sameTarget(a, b) {
  return Boolean(a && b) && a.host.toLowerCase() === b.host.toLowerCase() && Number(a.port) === Number(b.port);
}

/** Добавляет профиль, заменяя прежний с тем же именем или тем же адресом. */
function addProfile(profiles, profile) {
  const list = Array.isArray(profiles) ? profiles.map(normalizeProfile).filter(Boolean) : [];
  const fresh = normalizeProfile(profile);
  if (!fresh) return list;
  const kept = list.filter(
    (item) => item.name.toLowerCase() !== fresh.name.toLowerCase() && !sameTarget(item, fresh),
  );
  return [...kept, fresh].slice(-MAX_PROFILES);
}

/** Удаляет профиль по имени («Друзья») или адресу («192.168.1.50:25565»). */
function removeProfile(profiles, key) {
  const list = Array.isArray(profiles) ? profiles : [];
  const found = findProfile(list, key);
  if (!found) return { profiles: list, removed: null };
  // findProfile возвращает нормализованную копию, поэтому сравниваем по имени и адресу.
  const kept = list.filter((item) => {
    const fresh = normalizeProfile(item);
    if (!fresh) return false;
    return fresh.name.toLowerCase() !== found.name.toLowerCase() && !sameTarget(fresh, found);
  });
  return { profiles: kept, removed: found };
}

/**
 * Ищет профиль по номеру из меню (1..N), имени (можно часть) или адресу.
 * Возвращает сам объект профиля или null.
 */
function findProfile(profiles, key) {
  const list = Array.isArray(profiles) ? profiles.map(normalizeProfile).filter(Boolean) : [];
  const query = String(key == null ? '' : key).trim();
  if (!query) return null;

  if (/^\d+$/.test(query)) {
    const index = Number(query) - 1;
    if (index >= 0 && index < list.length) return list[index];
  }

  const lower = query.toLowerCase();
  const exact = list.find((item) => item.name.toLowerCase() === lower);
  if (exact) return exact;
  const byAddress = list.find((item) => `${item.host}:${item.port}`.toLowerCase() === lower);
  if (byAddress) return byAddress;
  const byPrefix = list.filter((item) => item.name.toLowerCase().startsWith(lower));
  return byPrefix.length === 1 ? byPrefix[0] : null;
}

/** Готовит поля конфига под выбранный профиль (host/port/версию/ник). */
function applyProfile(config, profile) {
  const fresh = normalizeProfile(profile);
  if (!fresh) return config;
  const next = { ...config, server: null, host: fresh.host, port: fresh.port };
  if (fresh.version) next.version = fresh.version;
  if (fresh.username) next.username = fresh.username;
  return next;
}

/** Профиль из текущих настроек — «сохранить как…». */
function profileFromConfig(config, name) {
  if (!config) return null;
  return normalizeProfile({
    name: name || config.name || `${config.host}:${config.port}`,
    host: config.host,
    port: config.port,
    version: config.version,
    username: config.username,
  });
}

module.exports = {
  DEFAULT_PORT,
  MAX_PROFILES,
  parseServerInput,
  normalizeProfile,
  formatProfile,
  addProfile,
  removeProfile,
  findProfile,
  applyProfile,
  profileFromConfig,
};
