'use strict';

/**
 * Интеграционный тест всей системы БЕЗ настоящей нейросети:
 *   Minecraft-сервер → src/index.js (в этом же процессе) → мок-«мозг» → игрок-клиент.
 *
 * Проверяет цепочку: чат игрока → агент → планировщик/действия → ответ в чат,
 * а также команду «стоп» и сохранение памяти.
 *
 * Мок-мозг (scripts/mock-ollama.js) — НЕ LLM: он лишь подставляет tool calls,
 * чтобы проверить интерфейс и исполнение. Настоящее мышление — только с Ollama.
 *
 * Запуск: npm run test:agent   (нужен сервер MC 1.21.11 на localhost:25565)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const mineflayer = require('mineflayer');
const { startMockOllama } = require('./mock-ollama');

const ROOT = path.resolve(__dirname, '..');
const BOT_NAME = 'bulba_int';
const OWNER = 'Steve';
const MOCK_PORT = 11435;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function report(name, ok, extra = '') {
  results.push({ name, ok, extra });
  console.log(`${ok ? '✅' : '❌'} ${name}${extra ? ` — ${extra}` : ''}`);
}

async function waitFor(fn, timeoutMs, interval = 400) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (_) {
      /* ждём дальше */
    }
    await sleep(interval);
  }
  return false;
}

async function main() {
  // --- конфиг для теста (отдельная память, без автономности) ---
  const configPath = path.join(os.tmpdir(), `bulba-int-${Date.now()}.json`);
  const memoryFile = path.join(os.tmpdir(), `bulba-int-memory-${Date.now()}.json`);
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const cfg = {
    ...base,
    host: process.env.MC_HOST || base.host,
    port: Number(process.env.MC_PORT || base.port),
    version: process.env.MC_VERSION || base.version,
    username: BOT_NAME,
    memoryFile,
    owner: OWNER,
    autonomy: { ...base.autonomy, enabled: false },
    ollama: { ...base.ollama, url: `http://127.0.0.1:${MOCK_PORT}` },
  };
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2));
  process.env.BULBA_CONFIG = configPath;
  process.env.BULBA_AUTONOMY = '0';
  if (!process.env.BULBA_LOG_LEVEL) process.env.BULBA_LOG_LEVEL = 'info';

  // --- мок-мозг ---
  const mock = await startMockOllama(MOCK_PORT);
  console.log(`Мок-мозг слушает 127.0.0.1:${MOCK_PORT}`);

  // --- Бульба в этом же процессе ---
  // eslint-disable-next-line global-require
  const { main: startBulba } = require('../src/index');
  const app = await startBulba();

  const ready = await waitFor(() => app.mc.ready, 60000);
  report('Бульба подключилась к серверу', !!ready);
  if (!ready) throw new Error('бот не зашёл в игру');

  const bot = app.mc.bot;

  // --- подготовка мира через RCON (необязательно) ---
  let rcon = null;
  try {
    const { Rcon } = require('rcon-client');
    rcon = await Rcon.connect({ host: cfg.host, port: 25575, password: 'bulba', timeout: 4000 });
    const send = (c) => rcon.send(c).catch(() => {});
    const p = bot.entity.position.floored();
    await send(`clear ${BOT_NAME}`);
    await send(`effect give ${BOT_NAME} instant_health 1 10`);
    await send('gamerule doMobSpawning false');
    await send('time set day');
    await send(`tp ${OWNER} ${p.x + 2} ${p.y} ${p.z}`);
    const tx = p.x + 4;
    const tz = p.z + 1;
    for (let i = 0; i < 5; i += 1) await send(`setblock ${tx} ${p.y + i} ${tz} oak_log`);
    for (const [dx, dy, dz] of [[0, 5, 0], [1, 4, 0], [-1, 4, 0], [0, 4, 1], [0, 4, -1]]) {
      await send(`setblock ${tx + dx} ${p.y + dy} ${tz + dz} oak_leaves`);
    }
    console.log('RCON: мир подготовлен (дерево рядом с ботом)');
  } catch (error) {
    console.log(`RCON недоступен (${error.message}) — тест продолжит без подготовки мира`);
  }

  // --- игрок-клиент ---
  const player = mineflayer.createBot({
    host: cfg.host,
    port: cfg.port,
    username: OWNER,
    auth: 'offline',
    version: cfg.version,
  });
  const chatLog = [];
  player.on('chat', (username, message) => {
    chatLog.push({ username, message, at: Date.now() });
    console.log(`[чат] ${username}: ${message}`);
  });
  const playerIn = await waitFor(() => player.entity, 30000);
  report('Игрок-клиент в игре', !!playerIn);
  await sleep(1500);

  const replyFromBulba = (re, since = 0) =>
    chatLog.some((m, i) => i >= since && m.username === BOT_NAME && re.test(m.message));

  // --- просьба добыть дерево ---
  const t0 = Date.now();
  const before = chatLog.length;
  player.chat('Бульба, добудь два бревна');
  const answered = await waitFor(() => replyFromBulba(/Готово|добыл|сделал|не смог|не получилось/i, before), 180000);
  report('Ответ на просьбу в чате', !!answered, answered ? `${Math.round((Date.now() - t0) / 1000)} с` : 'таймаут');

  const logs = bot.inventory.items().filter((i) => i.name.endsWith('_log')).reduce((s, i) => s + i.count, 0);
  report('Бот реально добыл дерево', logs >= 2, `${logs} бревна(ев) в инвентаре`);

  const tasksInMemory = app.memory.data.tasks.length;
  report('Задача записана в память', tasksInMemory > 0, `${tasksInMemory} задач в истории`);

  // --- команда стоп ---
  const beforeStop = chatLog.length;
  player.chat('Бульба, стоп');
  const stopped = await waitFor(() => replyFromBulba(/стою|и так стою|стоп/i, beforeStop), 20000);
  report('Команда «стоп» обработана', !!stopped);

  // --- свободный режим (автономность) ---
  app.config.autonomy.enabled = true;
  app.config.autonomy.useLLM = false;
  app.config.autonomy.idleIntervalMs = 6000;
  app.autonomy.start();
  app.autonomy.nextAt = 0; // не ждём startDelayMs из конфига
  app.autonomy.cooldownUntil = 0;
  const autoTask = await waitFor(() => app.tasks.active && app.tasks.active.type === 'autonomy', 45000, 500);
  report('Свободный режим сам начинает действовать', !!autoTask, autoTask ? autoTask.title : 'таймаут');
  if (autoTask) {
    app.tasks.cancelActive('конец теста');
    app.autonomy.stop();
    await sleep(1500);
  }

  // --- память на диске ---
  app.memory.save();
  const memoryOk = await waitFor(() => {
    try {
      const data = JSON.parse(fs.readFileSync(memoryFile, 'utf8'));
      return data.owner && data.owner.name === OWNER && Array.isArray(data.history) && data.history.length > 1;
    } catch (_) {
      return false;
    }
  }, 8000);
  report('Память сохранена (владелец + история)', !!memoryOk);

  // --- итог ---
  console.log('\n================ РЕЗУЛЬТАТ ИНТЕГРАЦИИ ================');
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}${r.extra ? ` — ${r.extra}` : ''}`);
  const failed = results.filter((r) => !r.ok);
  console.log(failed.length ? `\nПровалов: ${failed.length}` : '\nВсе проверки пройдены ✅');

  try {
    player.quit('тест закончен');
  } catch (_) {
    /* ignore */
  }
  if (rcon) await rcon.end().catch(() => {});
  await new Promise((resolve) => mock.close(resolve));
  try {
    fs.unlinkSync(configPath);
  } catch (_) {
    /* ignore */
  }
  app.tasks.stop();
  app.survival.stop();
  app.autonomy.stop();
  await app.mc.stop().catch(() => {});
  app.memory.close();
  setTimeout(() => process.exit(failed.length ? 1 : 0), 600);
}

main().catch((error) => {
  console.error('Интеграционный тест упал:', error.stack || error.message);
  setTimeout(() => process.exit(1), 600);
});
