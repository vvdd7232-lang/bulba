'use strict';

const fs = require('fs');
const path = require('path');
const { toInt } = require('./utils');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_CONFIG = path.join(ROOT, 'config.json');

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function deepMerge(base, override) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  if (!isPlainObject(override)) return out;
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = deepMerge(out[key], value);
    else out[key] = value;
  }
  return out;
}

/** Разбирает строку «хост:порт» (или просто «хост»). Поддержка IPv6: [::1]:25565. */
function parseServerString(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw) return null;
  const ipv6 = raw.match(/^\[([^\]]+)\](?::(\d{1,5}))?$/);
  if (ipv6) return { host: ipv6[1], port: ipv6[2] ? Number(ipv6[2]) : null };
  const idx = raw.lastIndexOf(':');
  if (idx > 0 && raw.indexOf(':') === idx) {
    const host = raw.slice(0, idx).trim();
    const port = Number(raw.slice(idx + 1));
    return { host, port: Number.isFinite(port) ? port : null };
  }
  return { host: raw, port: null };
}

/**
 * Приводит ник к допустимому виду: в Minecraft разрешены латиница, цифры и «_».
 * Длину не обрезаем (серверы в offline-режиме обычно пускают и 17 символов),
 * но подсказываем про лимит 16 в index.js.
 */
const CYRILLIC = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y',
  к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f',
  х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

function transliterate(text) {
  return String(text)
    .toLowerCase()
    .split('')
    .map((ch) => (CYRILLIC[ch] !== undefined ? CYRILLIC[ch] : ch))
    .join('');
}

function normalizeUsername(value, fallback) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return fallback;
  // Русские ники автоматически превращаются в латиницу: «Бульба» → «Bulba».
  const latin = /[а-яё]/i.test(raw) ? transliterate(raw) : raw;
  const cleaned = latin.replace(/[^A-Za-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
  const letters = (cleaned.match(/[A-Za-z0-9]/g) || []).length;
  if (letters < 3) return fallback;
  // В Minecraft 1.21.x сервер отбрасывает ники длиннее 16 символов ещё на входе
  // (Invalid hello packet), поэтому обрезаем — иначе бот просто не зайдёт.
  return cleaned.slice(0, 16);
}

const DEFAULTS = {
  // ── Куда подключаться ────────────────────────────────────────────────
  // Можно указать server: "192.168.1.10:25565" (или "play.example.com"),
  // либо отдельно host/port. Серверное поле главнее.
  server: null,
  // Команды, которые бот отправляет в чат сразу после входа.
  // Нужны серверам с AuthMe/регистрацией: ["/login мойпароль"].
  joinCommands: [],
  // Сохранённые серверы для меню запуска (см. npm start и scripts/servers.js).
  profiles: [],
  lastProfile: null,
  host: 'localhost',
  port: 25565,
  // ── Кем заходить ─────────────────────────────────────────────────────
  username: 'bulba_king3000_AI',
  auth: 'offline',
  // Версия игры. 'auto' — определить по самому серверу (удобно для любых сборок).
  version: '1.21.11',
  owner: null,
  logLevel: 'info',
  memoryFile: 'data/memory.json',
  ollama: {
    url: 'http://127.0.0.1:11434',
    model: 'qwen2.5-coder:3b',
    temperature: 0.35,
    plannerTemperature: 0.1,
    numCtx: 6144,
    numPredict: 512,
    timeoutMs: 120000,
    keepAlive: '20m',
  },
  agent: {
    maxSteps: 20,
    maxToolCalls: 30,
    maxToolCallsPerStep: 3,
    taskTimeoutMs: 900000,
    taskAttempts: 2,
    historyMessages: 12,
    stateHistoryLimit: 40,
    historyCharBudget: 5000,
  },
  actions: {
    // Строительство по координатам: сколько блоков за один запрос и с какого
    // расстояния бот может ставить (в Minecraft это ~4.5 блока).
    buildMaxBlocks: 128,
    buildReach: 4,
    mineRadius: 48,
    maxMineRadius: 128,
    pathTimeoutMs: 90000,
    collectTimeoutMs: 25000,
    giveDistance: 3,
    followDistance: 2,
    exploreRadius: 32,
  },
  navigation: {
    // Ограниченное восстановление; noPath не ждёт общего таймаута задачи.
    stuckMs: 4500,
    maxReplans: 2,
    noPathGraceMs: 350,
    blockRetryMs: 30000,
    approachTimeoutMs: 20000,
    interactionReach: 4.2,
  },
  survival: {
    eatAtFood: 16,
    criticalHealth: 7,
    fleeDistance: 20,
    tickMs: 3000,
    stuckTimeoutMs: 180000,
  },
  // ── Заходить на тот сервер, где сейчас владелец ──────────────────────
  // Бот проверяет список серверов (профили + servers) и переезжает туда,
  // где в списке игроков виден ник владельца.
  ownerWatch: {
    // следить и переезжать автоматически
    enabled: false,
    // какие серверы проверять (кроме сохранённых профилей): ["26.4.28.255:6767"]
    servers: [],
    // как часто проверять, мс
    intervalMs: 60000,
    // переезжать самому (false — только сообщать в лог)
    autoSwitch: true,
  },
  // ── Идти за игроком по миру (флаг --follow) ──────────────────────────
  follow: {
    // держаться за владельцем с самого входа в игру
    enabled: false,
    // на каком расстоянии останавливаться (в блоках)
    distance: 3,
    // заходить за игроком в портал (незер/энд), если он ушёл в другой мир
    portals: true,
    // снова идти за игроком после смерти и возрождения
    afterDeath: true,
  },
  // ── «Живой игрок»: сам ставит цели и делает их (см. src/life.js) ──────
  life: {
    // вести себя как игрок, когда никто не командует
    enabled: true,
    // размер домика, который строит сам (5 — если хватает материала, иначе 3)
    shelterSize: 5,
    shelterHeight: 3,
    // сколько ждать между своими делами, мс
    pauseMs: 8000,
    // сколько времени даётся на одну свою цель (дом строится долго)
    maxGoalMs: 600000,
    // рассказывать в чат о своих делах (если владелец рядом)
    chatReports: true,
  },
  autonomy: {
    enabled: true,
    idleIntervalMs: 60000,
    startDelayMs: 45000,
    maxTaskMs: 240000,
    chatReports: true,
    useLLM: true,
  },
  fallbackBrain: true,
  // ── Поведение лаунчера (npm start / start.sh / start.bat) ────────────
  launch: {
    // ставить зависимости автоматически, если их нет или package.json новее
    autoInstall: true,
    // поднимать `ollama serve`, если Ollama установлена, но не запущена
    autoStartOllama: true,
    // пинговать Minecraft-сервер перед запуском и предупреждать
    checkServer: true,
    // качать модель через `ollama pull`, если её нет (по умолчанию только подсказка)
    pullModel: false,
  },
};

function loadConfig(options = {}) {
  let fileCfg = {};
  const configPath = options.configPath || process.env.BULBA_CONFIG || DEFAULT_CONFIG;
  if (fs.existsSync(configPath)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (error) {
      throw new Error(`Не удалось прочитать ${configPath}: ${error.message}`);
    }
  }

  let cfg = deepMerge(DEFAULTS, fileCfg);

  const env = process.env;
  const envOverride = {
    server: env.MC_SERVER || env.BULBA_SERVER,
    host: env.MC_HOST || env.BULBA_HOST,
    port: env.MC_PORT || env.BULBA_PORT,
    username: env.MC_USERNAME || env.BULBA_USERNAME,
    version: env.MC_VERSION || env.BULBA_VERSION,
    owner: env.BULBA_OWNER,
    logLevel: env.BULBA_LOG_LEVEL,
    ollama: {
      url: env.OLLAMA_URL || env.OLLAMA_HOST,
      model: env.OLLAMA_MODEL,
    },
    autonomy: {
      enabled:
        env.BULBA_AUTONOMY == null
          ? undefined
          : !['0', 'false', 'off', 'no'].includes(String(env.BULBA_AUTONOMY).toLowerCase()),
    },
    follow: {
      enabled:
        env.BULBA_FOLLOW == null
          ? undefined
          : !['0', 'false', 'off', 'no'].includes(String(env.BULBA_FOLLOW).toLowerCase()),
    },
  };
  cfg = deepMerge(cfg, envOverride);

  if (options.port != null) cfg.port = options.port;
  if (options.host != null) cfg.host = options.host;
  if (options.server != null) cfg.server = options.server;
  if (options.username != null) cfg.username = options.username;
  if (options.version != null) cfg.version = options.version;
  if (options.model != null) cfg.ollama.model = options.model;
  if (options.noAutonomy) cfg.autonomy.enabled = false;
  if (options.follow != null) cfg.follow.enabled = !!options.follow;
  cfg.follow.distance = toInt(cfg.follow.distance, 3, 1, 8);
  cfg.life.shelterSize = toInt(cfg.life.shelterSize, 5, 3, 9);
  cfg.life.shelterHeight = toInt(cfg.life.shelterHeight, 3, 2, 5);
  cfg.life.pauseMs = toInt(cfg.life.pauseMs, 8000, 1000, 300000);
  cfg.life.maxGoalMs = toInt(cfg.life.maxGoalMs, 600000, 30000, 3600000);
  if (options.ownerWatch != null) cfg.ownerWatch.enabled = !!options.ownerWatch;
  cfg.ownerWatch.intervalMs = toInt(cfg.ownerWatch.intervalMs, 60000, 10000, 3600000);
  cfg.ownerWatch.servers = (Array.isArray(cfg.ownerWatch.servers) ? cfg.ownerWatch.servers : [])
    .map((entry) => (typeof entry === 'string' ? entry.trim() : entry))
    .filter(Boolean)
    .slice(0, 40);

  // «server: host:port» удобнее, чем два поля — поддерживаем оба варианта.
  const fromServer = parseServerString(cfg.server);
  if (fromServer) {
    // Явные --host/--port и переменные окружения важнее строки server.
    const explicitHost = options.host != null || env.MC_HOST || env.BULBA_HOST;
    const explicitPort = options.port != null || env.MC_PORT || env.BULBA_PORT;
    if (!explicitHost && fromServer.host) cfg.host = fromServer.host;
    if (!explicitPort && fromServer.port) cfg.port = fromServer.port;
  }

  cfg.port = toInt(cfg.port, 25565, 1, 65535);
  if (!cfg.host) cfg.host = 'localhost';
  cfg.host = String(cfg.host).trim().replace(/^https?:\/\//i, '');
  const rawUsername = String(cfg.username == null ? '' : cfg.username).trim();
  cfg.username = normalizeUsername(cfg.username, 'bulba_king3000_AI');
  cfg.usernameWasTrimmed = rawUsername.length > 16;
  cfg.version = cfg.version === 'auto' || cfg.version === null ? 'auto' : String(cfg.version).trim();
  if (!['offline', 'microsoft'].includes(cfg.auth)) cfg.auth = 'offline';
  cfg.memoryFile = path.isAbsolute(cfg.memoryFile) ? cfg.memoryFile : path.join(ROOT, cfg.memoryFile);

  // Профили серверов: чистим мусор, чтобы меню не падало на кривой записи.
  const { normalizeProfile } = require('./profiles');
  cfg.profiles = (Array.isArray(cfg.profiles) ? cfg.profiles : []).map(normalizeProfile).filter(Boolean);
  cfg.lastProfile = cfg.lastProfile ? String(cfg.lastProfile).trim().slice(0, 40) : null;
  cfg.root = ROOT;

  return cfg;
}

/** Достраивает частичный конфиг до полного (используется лаунчером при починке config.json). */
function normalizeConfig(partial) {
  const cfg = deepMerge(DEFAULTS, isPlainObject(partial) ? partial : {});
  // Профили серверов чистим и здесь: файл мог быть правлен руками или починен лаунчером.
  const { normalizeProfile } = require('./profiles');
  cfg.profiles = (Array.isArray(cfg.profiles) ? cfg.profiles : []).map(normalizeProfile).filter(Boolean);
  cfg.lastProfile = cfg.lastProfile ? String(cfg.lastProfile).trim().slice(0, 40) : null;
  return cfg;
}

module.exports = {
  loadConfig,
  normalizeConfig,
  DEFAULTS,
  deepMerge,
  ROOT,
  parseServerString,
  normalizeUsername,
};
