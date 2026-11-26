'use strict';

const fs = require('fs');
const path = require('path');
const mineflayer = require('mineflayer');
const { pathfinder } = require('mineflayer-pathfinder');
const { SafeMovements, normalizeDoorPath } = require('./navigation');
const collectBlock = require('mineflayer-collectblock');
const { sanitizeChat, sleep, errorMessage, withTimeout } = require('./utils');
const { maskSecret } = require('./chatinput');

/**
 * Спрашивает у сервера его версию (status-пинг) — нужно для version: "auto".
 * Возвращает { version, protocol, players, motd }.
 */
async function pingServer({ host, port, timeoutMs = 8000 }) {
  const protocol = require('minecraft-protocol');
  const info = await withTimeout(
    new Promise((resolve, reject) => {
      protocol.ping({ host, port, closeTimeout: timeoutMs }, (error, response) => {
        if (error) reject(error);
        else resolve(response);
      });
    }),
    timeoutMs + 2000,
    'пинг сервера',
  );
  // Forge/NeoForge сообщают список модов прямо в пинге; Fabric — нет (узнаем при входе).
  const modList = info?.modinfo?.modList || info?.forgeData?.mods;
  return {
    version: info?.version?.name || null,
    protocol: info?.version?.protocol ?? null,
    players: info?.players || null,
    motd: typeof info?.description === 'string' ? info.description : JSON.stringify(info?.description || ''),
    modded: Array.isArray(modList) && modList.length > 0 ? `${modList.length} шт.` : null,
  };
}

/**
 * Приводит NBT-значение (prismarine-nbt: {type, value}) к обычным JS-данным.
 * Нужно потому, что причина кика приходит то строкой, то JSON-компонентом,
 * то NBT-обёрткой вида {type:'compound', value:{ text:{type:'string', value:'…'} }}.
 */
function unwrapNbt(value) {
  if (value == null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(unwrapNbt);
  if (typeof value.type === 'string' && 'value' in value) {
    switch (value.type) {
      case 'string':
        return value.value;
      case 'byte':
        return value.value === 1;
      case 'compound':
        return unwrapNbt(value.value);
      case 'list': {
        const inner = value.value;
        if (inner == null) return [];
        if (Array.isArray(inner)) return inner.map(unwrapNbt);
        if (typeof inner === 'object' && 'value' in inner) {
          return Array.isArray(inner.value) ? inner.value.map(unwrapNbt) : [];
        }
        return [];
      }
      default:
        return value.value;
    }
  }
  const out = {};
  for (const [key, val] of Object.entries(value)) out[key] = unwrapNbt(val);
  return out;
}

/** Разворачивает текстовый компонент Minecraft («{text, extra}») в обычную строку. */
function chatComponentToText(reason) {
  if (reason == null) return '';
  if (typeof reason === 'string') return reason;
  if (typeof reason === 'number') return String(reason);
  if (Array.isArray(reason)) return reason.map(chatComponentToText).join('');
  if (typeof reason !== 'object') return String(reason);

  const plain = typeof reason.type === 'string' && 'value' in reason ? unwrapNbt(reason) : reason;
  if (typeof plain === 'string') return plain;
  if (Array.isArray(plain)) return plain.map(chatComponentToText).join('');
  if (typeof plain !== 'object' || plain == null) return '';

  let out = '';
  // Компонент может быть «сокращённой записью» текста: { "": "строка" }.
  if (typeof plain[''] === 'string') out += plain[''];
  if (typeof plain.text === 'string') out += plain.text;
  else if (typeof plain.translate === 'string') {
    const args = Array.isArray(plain.with) ? plain.with.map(chatComponentToText).join(' ') : '';
    out += args ? `${plain.translate} ${args}` : plain.translate;
  } else if (typeof plain.value === 'string' || typeof plain.value === 'number') out += String(plain.value);
  if (Array.isArray(plain.extra)) out += plain.extra.map(chatComponentToText).join('');
  return out;
}

// Версия игры в тексте: «Please use 1.21.5», «This server is version 1.21.11, you are using 1.21.4».
const VERSION_IN_KICK = /(?:use|version|нужна|requires)\D{0,20}(\d+\.\d+(?:\.\d+)?)(?!\.\d)/i;
const SERVER_VERSION_MISMATCH = /this server is version\s+(\d+\.\d+(?:\.\d+)?)/i;

/**
 * Читает бренд сервера из пакета minecraft:brand.
 * Приходит в трёх видах: готовая строка (mineflayer декодирует сам),
 * Buffer с varint-длиной впереди, либо { type:'Buffer', data:[...] }.
 * У Forge/NeoForge после бренда идёт список модов — берём только название.
 */
function decodeBrand(data) {
  if (data == null) return null;
  if (typeof data === 'string') {
    const text = data.trim();
    if (!text) return null;
    if (text.startsWith('{') || text.startsWith('[')) {
      try {
        return chatComponentToText(JSON.parse(text)).trim() || null;
      } catch (_) {
        return text;
      }
    }
    return text;
  }
  let buf = null;
  if (Buffer.isBuffer(data)) buf = data;
  else if (Array.isArray(data)) buf = Buffer.from(data);
  else if (data.type === 'Buffer' && Array.isArray(data.data)) buf = Buffer.from(data.data);
  else if (Array.isArray(data.data)) buf = Buffer.from(data.data);
  if (!buf || buf.length === 0) return null;
  const len = buf[0] < buf.length ? buf[0] : buf.length - 1;
  const text = buf
    .slice(1, 1 + len)
    .toString('utf8')
    .replace(/[\u0000-\u001f]/g, '') // у Forge следом идёт бинарный список модов
    .trim();
  return text || null;
}

/**
 * Объясняет, почему сервер не пустил бота, по-русски и что с этим делать.
 * Возвращает { text, advice[], permanent, suggestedVersion }.
 * permanent: переподключаться бессмысленно, пока не поменяют настройки.
 */
function explainKick(rawReason, { host, port, version } = {}) {
  const text = chatComponentToText(rawReason).replace(/\s+/g, ' ').trim();
  const addr = `${host || 'localhost'}:${port || 25565}`;
  const base = { text, advice: [], permanent: false, suggestedVersion: null };
  if (!text) return { ...base, text: 'кик без причины' };

  if (/requires\s+Fabric\s+Loader\s+and\s+Fabric\s+API|requires Fabric/i.test(text)) {
    return {
      ...base,
      permanent: true,
      advice: [
        `сервер ${addr} требует клиент с Fabric — а Бульба обычный (vanilla) клиент, модов у неё нет`,
        'Сам Fabric API боту не мешает: проверено — с одним Fabric API он заходит и работает',
        'Мешают моды, которые добавляют блоки/предметы/мобы и требуют их наличия у клиента',
        'Вариант 1 (проще всего, сервер не трогаем-мир не трогаем): поставить на сервер мод «Bypass Fabric Check» (Fabric, server-side) и выполнить /bypass on — проверено: после этого Бульба заходит, добывает и крафтит',
        'Вариант 2: убрать из папки mods те моды, которые требуют клиентскую часть (в логе сервера они перечислены: «registry entry namespaces may be related»)',
        'Вариант 3: держать для Бульбы отдельный сервер без таких модов (тот же мир/сид, ванильный)',
        'Модовые блоки и предметы бот всё равно не знает: он будет работать с обычными (дерево, камень, руда, крафт)',
      ],
    };
  }
  if (/Missing mods|mod rejections|requires .{0,40}mods?\b/i.test(text) || /Not enough mods/i.test(text)) {
    return {
      ...base,
      permanent: true,
      advice: [
        `сервер ${addr} на Forge/NeoForge и требует у клиента те же моды`,
        'Бульба — vanilla-клиент, моды Forge установить в неё нельзя',
        'Если моды только серверные (без блоков и предметов) — сервер должен пускать ванильных игроков; проверь, что в mods нет модов с обязательной клиентской частью',
        'Иначе держи для Бульбы отдельный сервер без модов',
      ],
    };
  }
  const mismatch = text.match(SERVER_VERSION_MISMATCH);
  if (mismatch || /Incompatible client|Outdated client|Outdated server|unsupported protocol|please specify the correct version/i.test(text)) {
    const m = mismatch || text.match(VERSION_IN_KICK);
    const suggested = m ? m[1] : null;
    return {
      ...base,
      permanent: true,
      suggestedVersion: suggested,
      advice: [
        `версия игры не совпала: сервер ${addr} не принял клиент ${version || 'из настроек'}`,
        suggested
          ? `Сервер просит ${suggested} — поставлю эту версию в config.json и попробую снова`
          : 'Поставь в config.json "version": "auto" — бот сам подстроится под сервер',
      ],
    };
  }
  if (/whitelist|белый список/i.test(text)) {
    return {
      ...base,
      permanent: true,
      advice: [
        `бот не в белом списке сервера ${addr}`,
        'В консоли сервера: whitelist add <ник бота> (ник из config.json) или white-list=false',
      ],
    };
  }
  if (/not authenticated|Failed to verify username|online-mode|invalid session/i.test(text)) {
    return {
      ...base,
      permanent: true,
      advice: [
        `сервер в online-mode (проверяет лицензию), а бот входит офлайн`,
        'В server.properties сервера: online-mode=false, затем перезапустить сервер',
      ],
    };
  }
  if (/banned|забанен/i.test(text)) {
    return { ...base, permanent: true, advice: [`ник бота забанен на ${addr}`, 'В консоли: pardon <ник>'] };
  }
  if (/server is full|Сервер полон/i.test(text)) {
    return { ...base, advice: [`на ${addr} нет свободных слотов`, 'Увеличь max-players или зайди позже'] };
  }
  return base;
}

/**
 * Человеческое объяснение типовых ошибок входа (используется и ботом, и лаунчером).
 * Возвращает строку по-русски: что именно не так и куда смотреть.
 */
function explainConnectError(error, { host, port } = {}) {
  const message = errorMessage(error) || '';
  const code = error && (error.code || (error.errors && error.errors[0] && error.errors[0].code));
  const addr = `${host || 'localhost'}:${port || 25565}`;
  if (code === 'ECONNREFUSED' || /ECONNREFUSED/.test(message)) {
    return `сервер ${addr} не отвечает: он не запущен или порт другой (проверь host/port в config.json)`;
  }
  if (code === 'ECONNRESET' || /ECONNRESET/.test(message)) {
    return `соединение с ${addr} сброшено: обычно это неверная версия игры (config.version) или плагин-античит`;
  }
  if (code === 'ETIMEDOUT' || /ETIMEDOUT|timeout/i.test(message)) {
    return `${addr} не ответил вовремя: сервер выключен, перегружен или блокирует порт (файрвол)`;
  }
  if (/ENOTFOUND|EAI_AGAIN/.test(message)) {
    return `не нашёл адрес «${host || ''}»: проверь написание IP/домена`;
  }
  return `${addr}: ${message}`;
}

/**
 * Отсекает не-чат: вывод серверных команд, системные сообщения, достижения,
 * вход/выход игроков. В 1.21 такие строки приходят как обычный чат и раньше
 * превращались в «задачи» вроде «Set bulbaking's game mode to Survival Mode]».
 */
const SERVER_LINE_PATTERNS = [
  /^\[(Server|Сервер|System|CHAT)]/i,
  /^(Set|Given|Summoned|Killed|Teleported|Modified|Toggled|Enabled|Disabled|Reloading)\b/i,
  /^(Gamerule|Difficulty|Weather|Time is set|Set the time|Default game mode)\b/i,
  /^(Opped|De-opped|Added|Removed)\b/i,
  /^(There are \d+ of a max|There are no players|Saved the game|Stopping the server)/i,
  /has made the advancement|has completed the challenge|has reached the goal/i,
  /получил(а)? достижение|задача выполнена|цель достигнута/i,
  /joined the game|left the game|присоединился к игре|покинул игру|вышел из игры/i,
  /Your game mode has been updated|Ваш режим игры/i,
  /^<--\s|^-->\s/,
  /^\[Not Secure]\s*$/i,
];

function isServerMessage(username, text, botUsername) {
  const value = String(text || '').trim();
  if (!value) return true;
  // Игрок не может написать строку, которая начинается с вывода команды —
  // но проверяем только явные шаблоны, чтобы не съесть обычную речь.
  for (const re of SERVER_LINE_PATTERNS) {
    if (re.test(value)) return true;
  }
  // Хвост от форматирования вида «... to Survival Mode]»
  if (/\]$/.test(value) && /(game mode|gamemode|режим игры)/i.test(value)) return true;
  if (botUsername && value.toLowerCase().includes(botUsername.toLowerCase()) && /'s |’s /.test(value)) {
    if (/(game mode|gamemode|health|hunger|experience|режим)/i.test(value)) return true;
  }
  return false;
}

/** Mineflayer-менеджер: подключение, переподключение, чат, смерть, движения. */
/** Ошибка «сервер недоступен» — это не баг клиента, а обычная ситуация (сервер выключен). */
function isTransientConnectError(message) {
  return /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ECONNRESET|socket hang up|timed out/i.test(
    String(message || ''),
  );
}

class MinecraftManager {
  constructor({ config, logger, memory }) {
    this.config = config;
    this.logger = logger;
    this.memory = memory;
    this.bot = null;
    this.connecting = false;
    this.closing = false;
    this.switching = false;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.onChat = null;
    this.onDeath = null;
    this.onReady = null;
    this.diedSinceSpawn = false;
    this.chatQueue = Promise.resolve();
  }

  get ready() {
    return !!(this.bot && this.bot.entity && this.bot.world);
  }

  get username() {
    return this.bot ? this.bot.username : this.config.username;
  }

  /** Человеческое объяснение типовых ошибок входа. */
  _explainConnectError(error) {
    return explainConnectError(error, { host: this.config.host, port: this.config.port });
  }

  /** Короткая причина для повторных попыток: длинный текст нужен только один раз. */
  _shortConnectError(error) {
    const message = errorMessage(error);
    if (/ECONNREFUSED/i.test(message)) return 'сервер не отвечает (ECONNREFUSED) — он выключен или порт другой';
    if (/ETIMEDOUT|timeout/i.test(message)) return 'сервер не ответил вовремя';
    if (/ENOTFOUND|EAI_AGAIN/i.test(message)) return 'адрес сервера не найден (DNS)';
    if (/ECONNRESET|socket hang up/i.test(message)) return 'соединение оборвалось';
    if (/EHOSTUNREACH|ENETUNREACH/i.test(message)) return 'до сервера нет маршрута';
    return this._explainConnectError(error);
  }

  async start() {
    try {
      await this.connect();
    } catch (error) {
      // Сервер прямо сказал, какую версию он ждёт: подстраиваемся один раз и пробуем снова.
      const retried = await this._retryWithKickVersion(error);
      if (retried) return this;
      this.logger.error('Не удалось подключиться: %s', this._explainConnectError(error));
      if (this.permanentFailure) {
        this.logger.error('Переподключение не поможет, пока не исправят причину (см. 🔧 выше)');
        return this;
      }
      this.scheduleReconnect();
    }
    return this;
  }

  /** Меняет version в config.json на ту, которую требует сервер, и пробует войти снова. */
  async _retryWithKickVersion(error) {
    const info = error && error.kick;
    const wanted = info && info.suggestedVersion;
    const cfg = this.config;
    if (!wanted || cfg.version === wanted || cfg.version === 'auto' || this._versionRetried) return false;
    this._versionRetried = true;
    this.logger.warn('Сервер просит версию %s (в настройках %s) — подстраиваюсь', wanted, cfg.version);
    cfg.version = wanted;
    this._saveVersion(wanted);
    this.permanentFailure = null;
    this.reconnectAttempts = 0;
    try {
      await this.connect();
      return true;
    } catch (retryError) {
      this.logger.error('С версией %s тоже не пустили: %s', wanted, errorMessage(retryError));
      return false;
    }
  }

  /** Запоминает рабочую версию в config.json, чтобы в следующий раз не спотыкаться. */
  _saveVersion(version) {
    try {
      const file = process.env.BULBA_CONFIG || path.join(this.config.root || process.cwd(), 'config.json');
      if (!fs.existsSync(file)) return;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw.version === version) return;
      raw.version = version;
      fs.writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
      this.logger.info('Записал версию %s в %s', version, file);
    } catch (error) {
      this.logger.debug('Не смог записать версию в конфиг: %s', errorMessage(error));
    }
  }

  connect() {
    if (this.connecting || this.closing) return Promise.resolve(false);
    this.connecting = true;
    const cfg = this.config;
    this.logger.info('Подключаюсь к %s:%s как %s (%s, %s)...', cfg.host, cfg.port, cfg.username, cfg.auth, cfg.version);

    return new Promise((resolve, reject) => {
      let settled = false;
      let bot;
      try {
        bot = mineflayer.createBot({
          host: cfg.host,
          port: cfg.port,
          username: cfg.username,
          auth: cfg.auth,
          // version: 'auto' → mineflayer/craft определит версию по ответу сервера
          version: cfg.version === 'auto' ? false : cfg.version,
          // Ошибки разбираем и логируем сами (см. onError) — иначе mineflayer
          // печатает в консоль сырой стектрейс ECONNREFUSED.
          hideErrors: true,
        });
      } catch (error) {
        this.connecting = false;
        reject(error);
        return;
      }

      this.bot = bot;
      // Бренд сервера приходит сразу после логина: fabric / forge / paper / vanilla.
      try {
        bot._client.on('custom_payload', (packet) => {
          if (!packet || packet.channel !== 'minecraft:brand') return;
          const brand = decodeBrand(packet.data);
          if (brand) {
            this.serverBrand = brand;
            if (/fabric|quilt/i.test(brand)) {
              this.logger.info('Сервер на %s — это нормально, Fabric API боту не мешает', brand);
            } else if (/forge|neoforge/i.test(brand)) {
              this.logger.info('Сервер на %s: если у модов есть клиентская часть, вход может не пустить', brand);
            } else {
              this.logger.debug('Бренд сервера: %s', brand);
            }
          }
        });
      } catch (_) {
        /* не критично */
      }
      bot.loadPlugin(pathfinder);
      bot.loadPlugin(collectBlock.plugin);

      const spawnTimeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.connecting = false;
        this.logger.warn('Сервер не ответил за 45 секунд');
        try {
          bot.quit();
        } catch (_) {
          /* ignore */
        }
        reject(new Error('таймаут подключения'));
      }, 45000);
      if (spawnTimeout.unref) spawnTimeout.unref();

      const cleanupPreSpawn = () => {
        clearTimeout(spawnTimeout);
        bot.removeListener('error', onError);
        bot.removeListener('kicked', onKicked);
        bot.removeListener('end', onEnd);
      };

      const onError = (error) => {
        // Часть проблем сервер сообщает не киком, а ошибкой клиента
        // («This server is version X, you are using Y») — разбираем так же.
        const info = explainKick(errorMessage(error), { host: cfg.host, port: cfg.port, version: cfg.version });
        if (info.suggestedVersion) {
          error.kick = info;
        } else if (info.permanent) {
          this.lastKick = info;
          this.permanentFailure = info;
          for (const line of info.advice) this.logger.warn('  🔧 %s', line);
        } else if (!isTransientConnectError(errorMessage(error))) {
          // Про «сервер выключен» сообщит переподключение — незачем трижды про одно и то же.
          this.logger.error('Ошибка клиента: %s', this._explainConnectError(error));
        }
        if (settled) return;
        settled = true;
        this.connecting = false;
        cleanupPreSpawn();
        reject(error);
      };
      const onKicked = (reason) => {
        const info = explainKick(reason, { host: cfg.host, port: cfg.port, version: cfg.version });
        this.lastKick = info;
        // Permanent — переподключаться бессмысленно (нужно менять настройки сервера/бота).
        this.permanentFailure = info.permanent ? info : null;
        this.logger.warn('Кикнули с сервера: %s', info.text || 'без причины');
        for (const line of info.advice) this.logger.warn('  🔧 %s', line);
        if (settled) return;
        settled = true;
        this.connecting = false;
        cleanupPreSpawn();
        const error = new Error(info.text || 'кик с сервера');
        error.kick = info;
        reject(error);
      };
      const onEnd = () => {
        this.logger.warn('Соединение закрыто до входа в игру');
        if (settled) return;
        settled = true;
        this.connecting = false;
        cleanupPreSpawn();
        reject(new Error('соединение закрыто'));
      };

      bot.once('error', onError);
      bot.once('kicked', onKicked);
      bot.once('end', onEnd);

      bot.once('spawn', () => {
        if (settled) return;
        settled = true;
        cleanupPreSpawn();
        this.connecting = false;
        this.reconnectAttempts = 0;
        this._setupBot(bot);
        this.logger.info(
          'Бульба в игре! Версия %s, позиция %s',
          bot.version || this.config.version,
          bot.entity.position,
        );
        if (this.onReady) {
          try {
            this.onReady(bot);
          } catch (error) {
            this.logger.error('onReady: %s', error.stack || error.message);
          }
        }
        resolve(true);
      });
    });
  }

  _setupBot(bot) {
    // движение
    try {
      const movements = new SafeMovements(bot);
      bot.pathfinder.setMovements(movements);
      bot.pathfinder.thinkTimeout = 2500;
      bot.pathfinder.tickTimeout = 25;
      bot.on('path_update', (result) => normalizeDoorPath(bot, result.path));
    } catch (error) {
      this.logger.warn('Не настроил pathfinder: %s', error.message);
    }

    // Коррекция позиции учитывается активным Navigator. Не храним здесь
    // отложенный setGoal: старый таймер возобновлял путь уже после «стой».
    this.forcedMoves = 0;
    bot.on('forcedMove', () => { this.forcedMoves += 1; });

    // Защита физики: prismarine-physics периодически выдаёт NaN в координаты
    // (чаще всего в бою/при отбрасывании), после чего сервер кикает бота
    // за «Invalid move player packet». Держим последнюю корректную позицию.
    this._lastGoodPos = null;
    this.physicsNaN = 0;
    bot.on('physicsTick', () => {
      if (!bot.entity || !bot.entity.position) return;
      const pos = bot.entity.position;
      if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
        this.physicsNaN += 1;
        if (this._lastGoodPos) pos.set(this._lastGoodPos.x, this._lastGoodPos.y, this._lastGoodPos.z);
        if (bot.entity.velocity) bot.entity.velocity.set(0, 0, 0);
        if (!Number.isFinite(bot.entity.yaw)) bot.entity.yaw = 0;
        if (!Number.isFinite(bot.entity.pitch)) bot.entity.pitch = 0;
        if (this.physicsNaN === 1 || this.physicsNaN % 50 === 0) {
          this.logger.warn('Сбой физики (NaN в координатах) — восстановил позицию, всего %d раз', this.physicsNaN);
        }
      } else if (!this._lastGoodPos) {
        this._lastGoodPos = pos.clone();
      } else {
        this._lastGoodPos.set(pos.x, pos.y, pos.z);
      }
    });

    // чат
    const handle = (username, message) => {
      if (!username || username === bot.username) return;
      const text = sanitizeChat(message, 260);
      if (!text) return;
      if (isServerMessage(username, text, bot.username)) return;
      this.logger.info('[чат] %s: %s', username, text);
      if (!this.onChat) return;
      this.chatQueue = this.chatQueue
        .then(() => this.onChat(username, text))
        .catch((error) => this.logger.error('Обработка чата: %s', error.stack || error.message));
    };
    bot.on('chat', (username, message) => handle(username, message));
    bot.on('whisper', (username, message) => handle(username, message));

    bot.on('death', () => {
      this.diedSinceSpawn = true;
      this.memory?.addStat('deaths');
      this.logger.warn('Бульба погиб');
      if (this.onDeath) {
        try {
          this.onDeath();
        } catch (error) {
          this.logger.error('onDeath: %s', error.message);
        }
      }
      // mineflayer сам жмёт «возродиться», но подстрахуемся
      setTimeout(() => {
        if (this.bot && !this.bot.isAlive) {
          try {
            this.bot.respawn();
          } catch (_) {
            /* ignore */
          }
        }
      }, 1500);
    });

    bot.on('spawn', () => {
      if (this.diedSinceSpawn) {
        this.diedSinceSpawn = false;
        this.logger.info('Возродился на %s', bot.entity ? bot.entity.position : '?');
        setTimeout(() => this.say('Я снова тут 🥔 Возродился.'), 2500);
      }
    });

    bot.on('playerJoined', (player) => {
      if (player.username === bot.username) return;
      this.logger.debug('Игрок зашёл: %s', player.username);
    });

    bot.on('error', (error) => this.logger.error('Ошибка: %s', errorMessage(error)));
    bot.on('kicked', (reason) => this.logger.warn('Кик: %s', typeof reason === 'string' ? reason : JSON.stringify(reason)));
    bot.on('end', () => {
      this.bot = null;
      if (this.switching) {
        this.logger.info('Отключился от прежнего сервера — переезжаю');
        return;
      }
      this.logger.warn('Соединение закрыто');
      if (!this.closing) this.scheduleReconnect();
    });
  }

  scheduleReconnect() {
    if (this.closing || this.reconnectTimer || this.permanentFailure) return;
    this.reconnectAttempts += 1;
    const delay = Math.min(30000, 2000 * 2 ** Math.min(this.reconnectAttempts, 4));
    this.logger.warn('Переподключение через %s с (попытка %d)', Math.round(delay / 1000), this.reconnectAttempts);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closing) return;
      this.connect().catch((error) => {
        this.logger.warn('Попытка %d не удалась: %s', this.reconnectAttempts, this._shortConnectError(error));
        if (this.reconnectAttempts === 5) {
          this.logger.warn('Сервер не отвечает уже 5 попыток — проверь, запущен ли он и тот ли порт в config.json');
        }
        this.scheduleReconnect();
      });
    }, delay);
    if (this.reconnectTimer.unref) this.reconnectTimer.unref();
  }

  say(text) {
    const clean = sanitizeChat(text, 240);
    if (!clean) return;
    this.logger.info('[Бульба] %s', clean);
    if (!this.ready) return;
    try {
      this.bot.chat(clean);
    } catch (error) {
      this.logger.warn('Не смог написать в чат: %s', error.message);
    }
  }

  /**
   * Отправить в чат текст «как есть» — без чистки, фильтров и правок.
   * Нужно для регистрации и серверных команд (/register, /login, /spawn):
   * там важна каждая буква, а пароль не должен попасть в лог.
   */
  rawChat(text) {
    const clean = String(text == null ? '' : text)
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean) return { ok: false, error: 'пустое сообщение' };
    if (!this.ready) return { ok: false, error: 'бот не в игре' };
    // 256 символов — предел одного чат-пакета в Minecraft.
    const payload = clean.slice(0, 256);
    this.logger.info('[Бульба] → %s', maskSecret(payload));
    try {
      this.bot.chat(payload);
    } catch (error) {
      this.logger.warn('Не смог отправить в чат: %s', errorMessage(error));
      return { ok: false, error: errorMessage(error) };
    }
    return { ok: true, sent: payload };
  }

  async waitSpawn(timeoutMs = 60000) {
    if (this.ready) return true;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.ready) return true;
      await sleep(500);
    }
    return false;
  }

  /**
   * Переезд на другой сервер без перезапуска бота:
   * отключаемся, запоминаем адрес в config.json и заходим заново.
   * Нужно для режима «заходить туда, где сейчас владелец».
   */
  async changeServer({ host, port, version = null }, { reason = 'переезд' } = {}) {
    const targetHost = String(host || '').trim().replace(/^https?:\/\//i, '');
    const targetPort = Number(port);
    if (!targetHost || !Number.isFinite(targetPort) || targetPort < 1 || targetPort > 65535) {
      return { ok: false, error: 'не понял адрес сервера' };
    }
    if (this.connecting) return { ok: false, error: 'уже подключаюсь — подожди секунду' };
    if (this.closing) return { ok: false, error: 'бот выключается' };
    const from = `${this.config.host}:${this.config.port}`;
    if (from === `${targetHost}:${targetPort}` && this.ready) {
      return { ok: true, same: true, server: from };
    }

    this.switching = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.permanentFailure = null;
    this.reconnectAttempts = 0;
    this.config.host = targetHost;
    this.config.port = targetPort;
    if (version) this.config.version = String(version);
    this._saveServer(targetHost, targetPort, version);
    this.logger.info('Переезд %s → %s:%s (%s)', from, targetHost, targetPort, reason);

    const bot = this.bot;
    this.bot = null;
    if (bot) {
      try {
        bot.quit(`Переезжаю на ${targetHost}:${targetPort}`);
      } catch (_) {
        /* соединение могло уже упасть */
      }
      // Ждём, пока старый клиент реально отключится (максимум 3 с).
      const deadline = Date.now() + 3000;
      while (bot && bot._client && !bot._client.endReason && Date.now() < deadline) {
        await sleep(150);
      }
      await sleep(400);
    }

    this.switching = false;
    try {
      await this.connect();
      if (this.onServerChange) {
        try {
          this.onServerChange({ host: targetHost, port: targetPort, from, reason });
        } catch (error) {
          this.logger.warn('onServerChange: %s', error.message);
        }
      }
      return { ok: true, server: `${targetHost}:${targetPort}`, from };
    } catch (error) {
      this.logger.error('Не смог зайти на %s:%s: %s', targetHost, targetPort, this._explainConnectError(error));
      if (!this.permanentFailure) this.scheduleReconnect();
      return { ok: false, error: this._shortConnectError(error), from };
    }
  }

  /** Запоминает адрес сервера в config.json, чтобы после перезапуска всё было верно. */
  _saveServer(host, port, version = null) {
    try {
      const file = process.env.BULBA_CONFIG || path.join(this.config.root || process.cwd(), 'config.json');
      if (!fs.existsSync(file)) return;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      raw.host = host;
      raw.port = port;
      // Строка server: "host:port" перекрывает host/port — убираем, чтобы не мешала.
      if (raw.server) raw.server = null;
      if (version) raw.version = version;
      fs.writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
      this.logger.debug('Записал сервер %s:%s в %s', host, port, file);
    } catch (error) {
      this.logger.debug('Не смог записать сервер в конфиг: %s', errorMessage(error));
    }
  }

  async stop() {
    this.closing = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.bot) {
      try {
        this.bot.quit('Бульба уходит спать');
      } catch (_) {
        /* ignore */
      }
    }
  }
}

module.exports = {
  chatComponentToText,
  decodeBrand,
  explainKick, MinecraftManager, pingServer, explainConnectError, isServerMessage };
