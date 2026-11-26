'use strict';

const readline = require('readline');
const { loadConfig } = require('./config');
const { createLogger } = require('./logger');
const { Memory } = require('./memory');
const { Planner } = require('./planner');
const { LLMClient } = require('./llm');
const { MinecraftManager, pingServer } = require('./minecraft');
const { World } = require('./world');
const { Actions } = require('./actions');
const { Tools } = require('./tools');
const { TaskManager } = require('./tasks');
const { Agent } = require('./agent');
const { Survival } = require('./survival');
const { watchOwner, collectServers } = require('./serverwatch');
const { Autonomy } = require('./autonomy');
const { errorMessage } = require('./utils');
const { parseManualChat, maskSecret } = require('./chatinput');
const { hasProfanity, isStatusQuestion } = require('./fallback');

const BOT_NAME_RE = /бульб|bulba/i;
const STOP_RE = /(^|[\s,.!])(стоп|stop|отмена|отмени|хватит|замри|стой|остановись)([\s,.!]|$)/i;

function consoleHelp() {
  return [
    'Консоль Бульбы:',
    '  <просьба>              обычная задача: «добудь 8 брёвен», «сделай кирку»',
    '  сказать <текст>        отправить в чат за бота: сказать /spawn',
    '  !<текст>               то же короче: !привет всем',
    '  /<команда>             серверная команда от имени бота: /register пароль, /login пароль',
    '  стоп                   остановить текущую задачу',
    '  статус                 состояние бота, задач, памяти (JSON)',
    '  автономность вкл|выкл  свободный режим',
    '  помощь                 эта справка',
  ].join('\n');
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--server' || arg === '-s') options.server = argv[++i];
    else if (arg === '--host') options.host = argv[++i];
    else if (arg === '--port' || arg === '-p') options.port = Number(argv[++i]);
    else if (arg === '--nick' || arg === '--username' || arg === '-n') options.username = argv[++i];
    else if (arg === '--version' || arg === '-v') options.version = argv[++i];
    else if (arg === '--model') options.model = argv[++i];
    else if (arg === '--owner') options.owner = argv[++i];
    else if (arg === '--config') options.configPath = argv[++i];
    else if (arg === '--no-autonomy') options.noAutonomy = true;
    else if (arg === '--follow') options.follow = true;
    else if (arg === '--owner-watch') options.ownerWatch = true;
    else if (arg === '--no-owner-watch') options.ownerWatch = false;
    else if (arg === '--no-follow') options.follow = false;
    else if (arg === '--help' || arg === '-h') options.help = true;
  }
  return options;
}

function printBanner(config) {
  console.log('');
  console.log('  ██████╗ ██╗   ██╗██╗     ██████╗  █████╗');
  console.log('  ██╔══██╗██║   ██║██║     ██╔══██╗██╔══██╗');
  console.log('  ██████╔╝██║   ██║██║     ██████╔╝███████║');
  console.log('  ██╔══██╗██║   ██║██║     ██╔══██╗██╔══██║');
  console.log('  ██████╔╝╚██████╔╝███████╗██████╔╝██║  ██║');
  console.log('  ╚═════╝  ╚═════╝ ╚══════╝╚═════╝ ╚═╝  ╚═╝');
  console.log(`  ИИ-напарник Minecraft | сервер ${config.host}:${config.port} | ник ${config.username}`);
  const mode = config.follow.enabled ? ' | иду за игроком: вкл' : config.autonomy.enabled ? ' | свободный режим: вкл' : '';
  console.log(`  Версия: ${config.version} | вход: ${config.auth}${mode}`);
  console.log(`  Мозг: ${config.ollama.model} @ ${config.ollama.url}`);
  console.log('');
}

function logOllamaStatus(status, config, logger) {
  if (status.available) {
    logger.info('Ollama на связи, модель %s готова', config.ollama.model);
    return;
  }
  if (status.serverUp) {
    logger.warn('Ollama отвечает, но модели «%s» нет.', config.ollama.model);
    logger.warn('  Выполни: ollama pull %s', config.ollama.model);
  } else {
    logger.warn('Ollama недоступна: %s', status.error);
    logger.warn('  Запусти: ollama serve   и   ollama pull %s', config.ollama.model);
  }
  logger.warn('  Пока работаю в аварийном режиме (простые правила). Мозг сам подхватится, когда Ollama поднимется.');
}

const JUMP_VERB_RE = /^(перейди|переедь|перейти|переехать|зайди|зайди-ка|залезь|переключись|переместись|сгоняй|go)(?=\s|$)/i;

/**
 * «перейди на 26.4.28.255:6767», «зайди на play.example.com» → { host, port }.
 * Понимает IPv4, домены и IPv6 в скобках; порт по умолчанию 25565.
 */
function parseServerJump(text) {
  const raw = String(text == null ? '' : text).trim();
  if (!JUMP_VERB_RE.test(raw)) return null;
  const match = raw.match(
    /(\[[0-9a-fA-F:]+\]|(?:\d{1,3}\.){3}\d{1,3}|[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+)(?::(\d{1,5}))?/,
  );
  // «зайди на localhost:25599» — хост без точки тоже годится, если есть порт.
  const simple = match ? null : raw.match(/([a-zA-Z0-9-]+):(\d{1,5})/);
  if (!match && !simple) return null;
  const host = (match ? match[1] : simple[1]).replace(/^\[|\]$/g, '').trim();
  const port = match && match[2] ? Number(match[2]) : simple ? Number(simple[2]) : 25565;
  if (!host || !Number.isFinite(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

/** Точечно правит config.json (не затирая остальные настройки). */
function patchConfigFile(config, patch) {
  try {
    const fs = require('fs');
    const path = require('path');
    const file = process.env.BULBA_CONFIG || path.join(config.root || process.cwd(), 'config.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const [key, value] of Object.entries(patch)) {
      raw[key] = value && typeof value === 'object' && !Array.isArray(value) ? { ...(raw[key] || {}), ...value } : value;
    }
    fs.writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Троттлинг ответов не-владельцам: true — можно ответить, false — уже отвечали
 * недавно. Вынесено отдельно, чтобы это можно было проверить офлайн-тестом.
 */
function strangerCooldown(windowMs = 60000) {
  const last = new Map();
  return (username, now = Date.now()) => {
    const key = String(username == null ? '' : username).toLowerCase();
    if (!key) return false;
    const previous = last.has(key) ? last.get(key) : -Infinity;
    if (now - previous < windowMs) return false;
    last.set(key, now);
    return true;
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log('BULBA AI — автономный ИИ-игрок Minecraft');
    console.log('');
    console.log('  Куда подключаться (любой из вариантов):');
    console.log('    npm start -- --server 192.168.1.10:25565 --nick Bulba');
    console.log('    npm start -- --host play.example.com --port 25565 --username Bulba');
    console.log('    задать host/port/username в config.json');
    console.log('');
    console.log('  Прочие флаги:');
    console.log('    --version 1.21.11|auto   версия игры (auto — определить по серверу)');
    console.log('    --owner Nick             сразу назначить хозяина');
    console.log('    --model qwen2.5-coder:3b модель Ollama');
    console.log('    --config путь.json       другой файл настроек');
    console.log('    --no-autonomy            без свободного режима');
    console.log('    --follow                 идти за игроком, куда он — туда и Бульба');
    console.log('    --no-follow              не включать сопровождение');
    console.log('    --owner-watch            заходить на тот сервер, где сейчас владелец');
    console.log('    --no-owner-watch         не следить за сервером владельца');
    console.log('');
    console.log('  Мастер настройки: npm run setup');
    console.log('  Проверка окружения: npm run doctor  (Node, зависимости, сервер, Ollama)');
    console.log('  Обычный запуск лучше делать через: npm start  (лаунчер всё проверит сам)');
    return;
  }
  const config = loadConfig(options);
  const logger = createLogger(config.logLevel);

  if (config.version === 'auto') {
    try {
      const info = await pingServer({ host: config.host, port: config.port });
      if (info.version) {
        config.version = info.version;
        logger.info('Сервер ответил: версия %s (протокол %s)', info.version, info.protocol);
        const known = require('minecraft-data').versions.pc.some((v) => v.minecraftVersion === info.version);
        if (!known) logger.warn('Версия %s неизвестна minecraft-data — возможны ошибки', info.version);
      } else {
        throw new Error('сервер не сообщил версию');
      }
    } catch (error) {
      logger.warn('Не смог определить версию сервера (%s) — беру 1.21.11', errorMessage(error));
      config.version = '1.21.11';
    }
  }
  printBanner(config);
  if (config.usernameWasTrimmed) {
    logger.warn('Ник пришлось сократить до 16 символов (лимит Minecraft 1.21.x): «%s»', config.username);
  }

  const memory = new Memory(config.memoryFile, logger);
  memory.load();
  if (config.owner) memory.setOwner(config.owner, 'из config.json');
  logger.info('Память: %s | владелец: %s', config.memoryFile, memory.getOwner() ? memory.getOwner().name : 'назначится при первом сообщении');

  const mcData = require('minecraft-data')(config.version);
  const planner = new Planner(mcData, logger);
  const llm = new LLMClient(config.ollama, logger);
  const ollamaStatus = await llm.check();
  logOllamaStatus(ollamaStatus, config, logger);

  const mc = new MinecraftManager({ config, logger, memory });
  const world = new World({ mc, mcData, memory, planner, config, logger });
  const actions = new Actions({ mc, world, planner, memory, mcData, config, logger });
  const tools = new Tools({ actions, world, memory, planner, config, logger });
  const tasks = new TaskManager({ logger, memory, config });
  const say = (text) => mc.say(text);
  const agent = new Agent({ llm, tools, world, memory, config, logger, say });
  const survival = new Survival({ mc, world, actions, tasks, memory, config, logger, say });
  const autonomy = new Autonomy({ mc, llm, tools, world, actions, tasks, memory, config, logger, say });

  let shuttingDown = false;

  // ── «Заходить на тот сервер, где сейчас владелец» ─────────────────────
  // Бот проверяет сохранённые серверы (профили + ownerWatch.servers) и, если
  // владелец оказался на другом, переезжает туда без перезапуска.
  let ownerWatcher = null;
  let switchingServer = false;

  function currentServer() {
    return { host: config.host, port: Number(config.port) };
  }

  function watchServerList() {
    return collectServers({
      config,
      profiles: Array.isArray(config.profiles) ? config.profiles : [],
      extra: Array.isArray(config.ownerWatch.servers) ? config.ownerWatch.servers : [],
    });
  }

  /** Добавляет сервер в список наблюдения (чтобы в следующий раз его тоже проверять). */
  function rememberWatchServer(server) {
    if (!server || !server.host) return;
    const entry = `${server.host}:${Number(server.port) || 25565}`;
    const known = (config.ownerWatch.servers || []).map((item) =>
      typeof item === 'string' ? item : `${item.host}:${item.port}`,
    );
    if (known.some((item) => item.toLowerCase() === entry.toLowerCase())) return;
    config.ownerWatch.servers = [...(config.ownerWatch.servers || []), entry].slice(-40);
    try {
      const fs = require('fs');
      const path = require('path');
      const file = process.env.BULBA_CONFIG || path.join(config.root || process.cwd(), 'config.json');
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      raw.ownerWatch = { ...(raw.ownerWatch || {}), servers: config.ownerWatch.servers };
      fs.writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
      logger.debug('Сервер %s добавлен в список наблюдения', entry);
    } catch (error) {
      logger.debug('Не смог записать список наблюдения: %s', error.message);
    }
  }

  /** Переезд на другой сервер: отменяем задачу, закрываем соединение, заходим заново. */
  async function switchToServer(target, reason = 'владелец на другом сервере') {
    if (switchingServer) return { ok: false, error: 'переезд уже идёт' };
    if (!target || !target.host) return { ok: false, error: 'не понял адрес' };
    if (mc.connecting) return { ok: false, error: 'сейчас подключаюсь' };
    const from = `${config.host}:${config.port}`;
    if (from === `${target.host}:${Number(target.port) || 25565}` && mc.ready) {
      return { ok: true, same: true, server: from };
    }
    switchingServer = true;
    try {
      tasks.cancelActive('переезд на другой сервер');
      await actions.stop('переезд на другой сервер').catch(() => {});
      if (mc.ready) {
        say(`Ты ушёл на другой сервер — догоняю 🥔 (${target.host}:${target.port})`);
        await new Promise((r) => setTimeout(r, 700));
      }
      rememberWatchServer(target);
      const result = await mc.changeServer({ host: target.host, port: target.port }, { reason });
      if (result.ok) logger.info('Переехал: теперь на %s:%s', target.host, target.port);
      else logger.warn('Переезд не удался: %s', result.error);
      return result;
    } finally {
      switchingServer = false;
    }
  }

  /** Включает слежение (если включено в настройках). */
  function startOwnerWatch() {
    if (!config.ownerWatch.enabled) return null;
    if (ownerWatcher) ownerWatcher.stop();
    ownerWatcher = watchOwner({
      servers: watchServerList,
      owner: () => (memory.getOwner() ? memory.getOwner().name : null),
      current: currentServer,
      ping: (host, port, timeoutMs) => pingServer({ host, port, timeoutMs }),
      intervalMs: config.ownerWatch.intervalMs,
      autoSwitch: config.ownerWatch.autoSwitch !== false,
      logger,
      onSwitch: (target) => switchToServer(target, 'владелец на другом сервере'),
      onCheck: (result) => {
        if (!result) return;
        if (result.found) {
          logger.debug('Владелец найден на %s:%s', result.found.host, result.found.port);
        } else if (result.hidden.length > 0) {
          logger.debug('Список игроков скрыт на %d сервере(ах) — проверить нельзя', result.hidden.length);
        }
      },
    });
    ownerWatcher.start();
    const list = watchServerList();
    logger.info(
      'Слежу за сервером владельца: %d сервер(ов), проверка каждые %d с',
      list.length,
      Math.round(config.ownerWatch.intervalMs / 1000),
    );
    if (list.length <= 1) {
      logger.info('  Список небольшой: добавь ещё серверы через меню лаунчера (пункт «f») или в ownerWatch.servers');
    }
    return ownerWatcher;
  }

  /** Проверить прямо сейчас, где владелец (для консоли и чата). */
  async function whereIsOwner({ announce = true } = {}) {
    const owner = memory.getOwner();
    if (!owner) return { found: null, reason: 'владелец ещё не назначен' };
    const list = watchServerList();
    const { findOwnerServer } = require('./serverwatch');
    const result = await findOwnerServer({
      servers: list,
      owner: owner.name,
      ping: (host, port, timeoutMs) => pingServer({ host, port, timeoutMs }),
    });
    if (announce) {
      const lines = result.checked.map(
        (item) =>
          `  ${item.server.host}:${item.server.port} — ${
            !item.up
              ? `не отвечает (${item.error})`
              : item.hidden
                ? `онлайн ${item.online ?? '?'}, список игроков скрыт`
                : `онлайн ${item.online ?? '?'}, игроки: ${item.names.slice(0, 6).join(', ') || '—'}`
          }`,
      );
      logger.info('Где владелец %s:', owner.name);
      for (const line of lines) logger.info('%s', line);
      if (result.found) logger.info('  → владелец на %s:%s', result.found.host, result.found.port);
      else logger.info('  → ни на одном сервере из списка его не видно');
    }
    return result;
  }

  /**
   * Отправить в чат текст за Бульбу — без правок и фильтров.
   * Так игрок регистрируется на серверах с AuthMe (`/register`, `/login`)
   * и пользуется любыми серверными командами.
   */
  function sendManualChat(text, source = 'игрок') {
    const result = mc.rawChat(text);
    if (result.ok) logger.info('Отправил в чат (%s): %s', source, maskSecret(result.sent));
    else logger.warn('Не отправил в чат (%s): %s — %s', source, maskSecret(text), result.error);
    return result;
  }

  function submitRequest(message, username) {
    const result = tasks.submitUser({
      title: message.slice(0, 120),
      request: message,
      player: username,
      run: (task) => agent.handleRequest({ text: message, player: username, task }),
    });
    if (!result.accepted) {
      say(result.reason);
      return null;
    }
    if (tasks.active && result.task.status === 'queued') {
      // Если бот просто гулял в свободном режиме — не пугаем «очередью».
      say(tasks.active.type === 'autonomy' ? 'Принял, уже берусь 🥔' : 'Принял, сделаю после текущей задачи 🥔');
    }
    return result.task;
  }

  // Чужому игроку отвечаем не чаще раза в минуту: иначе «бульба, бульба, бульба»
  // превращается в поток одинаковых отказов (реальный случай в логе).
  const canAnswerStranger = strangerCooldown();

  function handleChat(username, message) {
    if (shuttingDown) return;
    const owner = memory.getOwner();
    const addressed = BOT_NAME_RE.test(message);

    if (!owner) {
      memory.setOwner(username, 'первый, кто заговорил с Бульбой');
      logger.info('Назначен владелец: %s', username);
      say(`Привет, ${username}! Я Бульба 🥔 Теперь слушаюсь тебя. Что делаем?`);
      submitRequest(message, username);
      return;
    }

    if (owner.name.toLowerCase() !== username.toLowerCase()) {
      if (addressed && canAnswerStranger(username)) {
        say(`${username}, я слушаюсь только ${owner.name}. Зови его 🙂`);
      } else if (addressed) {
        logger.debug('Чужому %s не отвечаю — недавно уже объяснял', username);
      }
      return;
    }

    // «перейди на 26.4.28.255:6767» — переезд по просьбе владельца.
    const jump = parseServerJump(message);
    if (jump) {
      say(`Переезжаю на ${jump.host}:${jump.port} 🥔`);
      logger.info('Владелец просит перейти на %s:%s', jump.host, jump.port);
      switchToServer(jump, 'по просьбе владельца').catch((error) => {
        logger.warn('Переезд: %s', error.message);
      });
      return;
    }

    // «!текст», «скажи текст», «сказать /register пароль» — отправляем как есть.
    const manual = parseManualChat(message);
    if (manual) {
      if (hasProfanity(manual)) {
        say('Мат писать не буду 🥔 — скажи нормально');
        return;
      }
      const result = sendManualChat(manual, username);
      if (!result.ok) say(`Не смог отправить в чат: ${result.error}`);
      return;
    }

    // «где ты?» не ставим в очередь за добычей — отвечаем сразу, даже если бот занят.
    if (tasks.active && isStatusQuestion(message) && !manual) {
      agent
        .handleRequest({ text: message, player: username, task: null })
        .catch((error) => logger.warn('Ответ на вопрос: %s', error.message));
      return;
    }

    if (STOP_RE.test(message)) {
      const wasBusy = tasks.cancelActive('по команде игрока');
      actions.stop('по команде игрока').catch(() => {});
      say(wasBusy ? 'Стою 🛑' : 'Я и так стою 🥔');
      return;
    }
    submitRequest(message, username);
  }

  mc.onChat = (username, message) => {
    try {
      handleChat(username, message);
    } catch (error) {
      logger.error('Чат: %s', error.stack || error.message);
    }
  };

  mc.onReady = () => {
    logger.info('Готов работать: владелец %s', memory.getOwner() ? memory.getOwner().name : 'ещё не назначен');
    // Команды входа из config.json (joinCommands) — например "/login пароль" для AuthMe.
    // Уходят раньше приветствия: на таких серверах до входа бот не может ни говорить, ни ходить.
    const joinCommands = (Array.isArray(config.joinCommands) ? config.joinCommands : [])
      .filter((command) => typeof command === 'string' && command.trim())
      .map((command) => command.trim());
    if (joinCommands.length > 0) {
      setTimeout(() => {
        for (const command of joinCommands) sendManualChat(command, 'config.joinCommands');
      }, 1200);
    }
    // «Заходить туда, где владелец»: запоминаем текущий сервер и включаем слежение.
    rememberWatchServer(currentServer());
    if (config.ownerWatch.enabled && !ownerWatcher) {
      startOwnerWatch();
      // Первая проверка — через полминуты, чтобы не дёргать серверы в момент входа.
      setTimeout(() => {
        if (!shuttingDown && ownerWatcher) ownerWatcher.checkNow().catch(() => {});
      }, 30000);
    }

    // «Идти за игроком» (лаунчер: пункт f, флаг --follow): включаем сразу после входа
    // и после каждого переподключения. Задачам это не мешает — сопровождение
    // уступает, пока бот занят, и возвращается, когда освободится.
    startFollowIfEnabled(joinCommands.length > 0 ? 4500 : 3200);
    const greetDelay = joinCommands.length > 0 ? 4000 : 2500;
    if (!llm.available) {
      setTimeout(() => {
        if (!llm.available) say('Я на месте, но мозг (Ollama) недоступен — пока работаю на простых правилах 🥔');
      }, greetDelay + 500);
    } else {
      setTimeout(() => say('Бульба на месте 🥔 Готов помогать!'), greetDelay);
    }
  };

  /**
   * Включает сопровождение владельца (если оно включено в настройках).
   * Вызывается после входа в игру и после возрождения; ничего не ломает,
   * если владелец ещё не назначен — тогда включится после его первого сообщения.
   */
  function startFollowIfEnabled(delayMs = 3000) {
    if (!config.follow.enabled) return null;
    const owner = memory.getOwner();
    if (!owner || !owner.name) {
      logger.debug('Сопровождение включено, но владелец ещё не известен');
      return null;
    }
    return setTimeout(() => {
      if (!mc.ready) return;
      const result = actions.followPlayer(owner.name, { distance: config.follow.distance });
      logger.info('Иду за игроком: %s (держусь в %d блоках)%s', owner.name, result.distance, result.portals ? ', с порталами' : '');
      if (!actions.hasOnlinePlayer(owner.name)) {
        logger.info('  %s сейчас не в сети — пойду за ним, как только зайдёт', owner.name);
      }
    }, Math.max(0, delayMs));
  }

  mc.onDeath = () => {
    tasks.cancelActive('я погиб', { retry: true });
    actions.stop('погиб').catch(() => {});
    // После возрождения снова идём за игроком — с задержкой на прогрузку мира.
    if (config.follow.afterDeath !== false) startFollowIfEnabled(8000);
  };

  tasks.on('finished', (task) => {
    if (!task.player) return; // автономные задачи не комментируем
    if (task.status === 'cancelled' && !/по команде игрока/i.test(task.error || '')) {
      say(`Задача отменена: ${task.error || 'причина неизвестна'}`);
    } else if (task.status === 'failed') {
      say(`Не смог выполнить: ${task.error || 'ошибка'}`);
    }
  });

  /**
   * Одна строка из консоли. Вынесено в функцию, чтобы это можно было тестировать
   * без терминала (в тестах stdin не интерактивный).
   */
  function handleConsoleLine(line) {
    const followCmd = /^(иди|следуй|беги|ходи)\s*(за\s*мной|за\s+\w+)?$/i.exec(String(line || '').trim());
    if (followCmd) {
      const owner = memory.getOwner();
      const target = followCmd[2] && !/мной/i.test(followCmd[2]) ? followCmd[2].replace(/^за\s+/i, '') : owner && owner.name;
      if (!target) {
        console.log('Не знаю, за кем идти: владелец ещё не назначен. Скажи «запомни владельца Ник» или задай owner в config.json');
        return { handled: true, action: 'follow' };
      }
      config.follow.enabled = true;
      const result = actions.followPlayer(target, { distance: config.follow.distance });
      console.log(`Иду за ${result.following} (${result.distance} бл.)${result.portals ? ', порталы включены' : ''}`);
      return { handled: true, action: 'follow' };
    }
    const text = String(line == null ? '' : line).trim();
    if (!text) return { handled: true, action: 'none' };

    // «сказать …» / «!…» / «/команда» — отправить в чат от имени Бульбы как есть.
    const manual = parseManualChat(text);
    if (manual) {
      if (hasProfanity(manual)) {
        console.log('Мат в чат не отправляю');
        return { handled: true, action: 'chat', ok: false, error: 'мат' };
      }
      const result = sendManualChat(manual, 'консоли');
      console.log(result.ok ? `Отправил: ${maskSecret(result.sent)}` : `Не отправил: ${result.error}`);
      return { handled: true, action: 'chat', ...result };
    }

    if (/^(стоп|stop|отмена)$/i.test(text)) {
      const wasBusy = tasks.cancelActive('по команде из консоли');
      actions.stop('консоль').catch(() => {});
      console.log(wasBusy ? 'Остановил текущую задачу' : 'Бот свободен');
      return { handled: true, action: 'stop' };
    }
    if (/^(статус|status)$/i.test(text)) {
      console.log(JSON.stringify({
        bot: world.snapshot({ task: tasks.active ? tasks.active.describe() : null }),
        tasks: tasks.snapshot(),
        llm: { model: config.ollama.model, available: llm.available, error: llm.lastError },
        memory: { owner: memory.getOwner(), base: memory.getBase(), stats: memory.data.stats },
      }, null, 2));
      return { handled: true, action: 'status' };
    }
    if (/^автономность\s+(вкл|on)$/i.test(text)) {
      config.autonomy.enabled = true;
      autonomy.start();
      console.log('Свободный режим включён');
      return { handled: true, action: 'autonomy' };
    }
    if (/^автономность\s+(выкл|off)$/i.test(text)) {
      config.autonomy.enabled = false;
      autonomy.stop();
      console.log('Свободный режим выключен');
      return { handled: true, action: 'autonomy' };
    }
    if (/^(где\s+владелец|владелец\s+где|где\s+хозяин)$/i.test(text)) {
      whereIsOwner().catch((error) => logger.warn('Где владелец: %s', error.message));
      return { handled: true, action: 'owner-watch' };
    }
    if (/^(следить|слежение)\s+(вкл|on|включи)$/i.test(text) || /^(за\s+владельцем|owner-watch)\s*(вкл|on)?$/i.test(text)) {
      config.ownerWatch.enabled = true;
      patchConfigFile(config, { ownerWatch: { ...config.ownerWatch, enabled: true } });
      startOwnerWatch();
      console.log('Слежу за сервером владельца — если он перейдёт, пойду туда же');
      return { handled: true, action: 'owner-watch' };
    }
    if (/^(следить|слежение)\s+(выкл|off|выключи)$/i.test(text)) {
      config.ownerWatch.enabled = false;
      patchConfigFile(config, { ownerWatch: { ...config.ownerWatch, enabled: false } });
      if (ownerWatcher) ownerWatcher.stop();
      ownerWatcher = null;
      console.log('Слежение за сервером владельца выключено');
      return { handled: true, action: 'owner-watch' };
    }
    const jumpConsole = parseServerJump(text);
    if (jumpConsole) {
      switchToServer(jumpConsole, 'по команде из консоли').catch((error) => logger.warn('Переезд: %s', error.message));
      return { handled: true, action: 'switch' };
    }
    if (/^(помощь|help|\?)$/i.test(text)) {
      console.log(consoleHelp());
      return { handled: true, action: 'help' };
    }
    submitRequest(text, 'КОНСОЛЬ');
    return { handled: true, action: 'task' };
  }

  // Консольный режим (если запущено в терминале)
  let rl = null;
  if (process.stdin.isTTY) {
    rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.on('line', (line) => {
      try {
        handleConsoleLine(line);
      } catch (error) {
        logger.error('Консоль: %s', error.stack || error.message);
      }
    });
    rl.on('close', () => {});
    logger.info('Консоль: задачи пиши прямо сюда; «сказать <текст>» или «/команда» — отправить в чат');
    logger.info('Подсказка по всем командам: помощь');
  }

  await mc.start();
  if (mc.permanentFailure) {
    // Сервер не пустит, пока не поправят причину: не крутим переподключение вхолостую.
    logger.error('Бот не вошёл на сервер. Что сделать — в подсказках 🔧 выше.');
    logger.error('Исправил? Запусти заново: npm start. Консоль бота пока работает (стоп/статус).');
  } else {
    survival.start();
    if (config.follow.enabled) {
      // Свободный режим уводит бота гулять — в режиме сопровождения это мешает.
      logger.info('Иду за игроком — свободный режим на паузе (чтобы не убегать). Включить: «автономность вкл»');
    } else {
      autonomy.start();
    }
  }

  async function shutdown(reason) {
    if (shuttingDown) return;
    shuttingDown = true;
    if (ownerWatcher) {
      ownerWatcher.stop();
      ownerWatcher = null;
    }
    logger.info('Останавливаюсь: %s', reason);
    survival.stop();
    autonomy.stop();
    tasks.stop();
    if (rl) rl.close();
    try {
      await mc.stop();
    } catch (_) {
      /* ignore */
    }
    memory.close();
    setTimeout(() => process.exit(0), 400);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    logger.error('Необработанный промис: %s', reason && reason.stack ? reason.stack : reason);
  });
  process.on('uncaughtException', (error) => {
    logger.error('Необработанное исключение: %s', error && error.stack ? error.stack : error);
  });

  return { config, logger, memory, mcData, planner, llm, mc, world, actions, tools, tasks, agent, survival, autonomy, sendManualChat, handleConsoleLine };
}

if (require.main === module) {
  main().catch((error) => {
    console.error('Критическая ошибка запуска:', errorMessage(error));
    console.error(error.stack);
    process.exit(1);
  });
}

module.exports = { main, parseArgs, strangerCooldown, parseServerJump };
