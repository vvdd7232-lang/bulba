'use strict';

/**
 * Живой тест «как игрок в чате» — проверяет именно те сценарии, на которых
 * Бульба раньше тупил (см. реальные логи игрока):
 *   - модель болтает «иду/нашёл», а делать должна реальные действия;
 *   - «добуть дерево» с опечаткой должно добывать, а не показывать состояние;
 *   - «принеси 8 брёвен» — добыть и отдать в руки;
 *   - «стой на месте», «иди ко мне»;
 *   - вывод серверных команд («Set bulbaking's game mode to Survival Mode]»)
 *     не должен становиться задачей.
 *
 * Мозг заменяется мок-сервером, который ВСЕГДА болтает и никогда не зовёт
 * инструменты — худший случай (маленькая модель только болтает).
 *
 * Запуск: npm run test:chat   (нужен сервер MC 1.21.11 на localhost:25565 + RCON)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const mineflayer = require('mineflayer');

const ROOT = path.resolve(__dirname, '..');
const BOT_NAME = 'bulba_chat';
const OWNER = 'Steve';
const MOCK_PORT = 11436;
const RCON_PORT = Number(process.env.E2E_RCON_PORT || 25575);
const RCON_PASSWORD = process.env.E2E_RCON_PASSWORD || 'bulba';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function report(name, ok, extra = '') {
  results.push({ name, ok });
  console.log(`${ok ? '✅' : '❌'} ${name}${extra ? ` — ${extra}` : ''}`);
}

async function waitFor(fn, timeoutMs, interval = 300) {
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

/** Мок-мозг «болтун»: отвечает текстом и никогда не вызывает инструменты. */
function startChattyMock(port) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/tags') {
        const wanted = (() => {
          try {
            return require('../config.json').ollama.model;
          } catch {
            return 'qwen2.5-coder:3b';
          }
        })();
        res.end(JSON.stringify({ models: [{ name: wanted, model: wanted }] }));
        return;
      }
      if (req.url === '/api/chat') {
        let body = {};
        try {
          body = JSON.parse(raw || '{}');
        } catch (_) {
          body = {};
        }
        const isPlanner = body.format === 'json';
        const content = isPlanner
          ? JSON.stringify({ goal: 'get_tree', steps: [{ text: 'идти к деревьям' }], needs: [], possible: true, reason: '' })
          : 'Идём к деревьям.';
        res.end(JSON.stringify({ model: body.model || 'qwen2.5-coder:3b', message: { role: 'assistant', content }, done: true }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

async function main() {
  const configPath = path.join(os.tmpdir(), `bulba-chat-${Date.now()}.json`);
  const memoryFile = path.join(os.tmpdir(), `bulba-chat-memory-${Date.now()}.json`);
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        ...base,
        host: process.env.MC_HOST || base.host,
        port: Number(process.env.MC_PORT || base.port),
        version: process.env.MC_VERSION || base.version,
        username: BOT_NAME,
        memoryFile,
        owner: OWNER,
        logLevel: process.env.BULBA_LOG_LEVEL || 'info',
        autonomy: { ...base.autonomy, enabled: false },
        ollama: { ...base.ollama, url: `http://127.0.0.1:${MOCK_PORT}` },
      },
      null,
      2,
    ),
  );
  process.env.BULBA_CONFIG = configPath;
  process.env.BULBA_AUTONOMY = '0';
  if (!process.env.BULBA_LOG_LEVEL) process.env.BULBA_LOG_LEVEL = 'warn';

  const mock = await startChattyMock(MOCK_PORT);
  const { main: runBot } = require('../src/index');
  const app = await runBot();

  const { Rcon } = require('rcon-client');
  const rcon = await Rcon.connect({ host: base.host, port: RCON_PORT, password: RCON_PASSWORD });
  const cmd = (c) => rcon.send(c).catch(() => null);
  // Пишем именно как игрок в чат (tellraw — это системное сообщение, не чат).
  let playerChat = () => {};
  const chat = (text) => playerChat(text);

  const player = mineflayer.createBot({
    host: base.host,
    port: Number(base.port),
    username: OWNER,
    auth: 'offline',
    version: base.version,
  });
  await new Promise((resolve, reject) => {
    player.once('spawn', resolve);
    player.once('error', reject);
    setTimeout(() => reject(new Error('владелец не зашёл')), 40000);
  });

  playerChat = (text) => player.chat(String(text));
  if (!(await app.mc.waitSpawn(60000))) throw new Error('бот не зашёл на сервер');

  await cmd('difficulty peaceful');
  await cmd('gamerule doMobSpawning false');
  await cmd('gamerule doDaylightCycle false');
  await cmd('time set day');
  await cmd('kill @e[type=zombie]');
  await cmd('kill @e[type=creeper]');
  await cmd(`clear ${BOT_NAME}`);
  await cmd(`clear ${OWNER}`);
  await cmd(`effect give ${BOT_NAME} minecraft:instant_health 1 10`);
  await cmd(`gamemode survival ${BOT_NAME}`);
  // Бота НЕ телепортируем: сервер 1.21.11 после принудительного tp начинает
  // «дёргать» клиента и бот замирает. Двигаем только игрока-владельца.
  const spawn = app.mc.bot.entity.position.floored();
  // Чистая арена: мир между прогонами накапливает ямы и деревья, из-за этого
  // бот иногда стартовал в яме и не мог дойти до своих же деревьев.
  await cmd(`fill ${spawn.x - 12} ${spawn.y - 2} ${spawn.z - 12} ${spawn.x + 12} ${spawn.y - 1} ${spawn.z + 12} minecraft:stone`);
  await cmd(`fill ${spawn.x - 12} ${spawn.y} ${spawn.z - 12} ${spawn.x + 12} ${spawn.y + 8} ${spawn.z + 12} minecraft:air`);
  await cmd('kill @e[type=item]');
  await cmd(`tp ${OWNER} ${spawn.x + 2} ${spawn.y} ${spawn.z + 2}`);
  await sleep(900);

  /** Сажает несколько дубов вокруг точки (ствол 5 блоков + шапка). */
  async function plantTrees(base, offsets) {
    for (const [dx, dz] of offsets) {
      const x = base.x + dx;
      const z = base.z + dz;
      for (let y = 0; y < 5; y += 1) await cmd(`setblock ${x} ${base.y + y} ${z} oak_log`);
      for (const [lx, ly, lz] of [[0, 5, 0], [1, 4, 0], [-1, 4, 0], [0, 4, 1], [0, 4, -1]]) {
        await cmd(`setblock ${x + lx} ${base.y + ly} ${z + lz} oak_leaves`);
      }
    }
  }

  // лес рядом: бот должен найти деревья сам
  await plantTrees(spawn, [[4, 2], [6, -3], [-5, 4]]);

  const botSay = [];
  const origSay = app.mc.say.bind(app.mc);
  app.mc.say = (text) => {
    botSay.push(String(text));
    return origSay(text);
  };
  const saySince = (index) => botSay.slice(index);

  const inventoryCount = (name) =>
    app.mc.bot.inventory.items().filter((i) => i.name === name).reduce((sum, i) => sum + i.count, 0);

  // ---- 1. Модель болтает, а дерево должно быть добыто ----
  {
    const before = botSay.length;
    await chat('добуть дерево');
    const done = await waitFor(() => inventoryCount('oak_log') > 0, 90000);
    report('«добуть дерево» → брёвна реально добыты (модель только болтала)', Boolean(done), done ? `${inventoryCount('oak_log')} шт` : 'брёвен нет');
    const replies = saySince(before);
    report(
      'в чат не ушла болтовня модели',
      !replies.some((t) => /^Идём к деревьям\.?$/i.test(String(t).trim())),
      replies.slice(-2).join(' | ') || 'молчал',
    );
  }

  // ---- 2. «принеси 8 брёвен» — добыть и отдать ----
  {
    const p = app.mc.bot.entity.position.floored();
    await cmd(`clear ${BOT_NAME}`);
    await plantTrees(p, [[3, 1], [5, -2], [-3, -3], [-5, 2]]);
    await cmd(`tp ${OWNER} ${p.x + 2} ${p.y} ${p.z}`);
    await sleep(800);
    const beforeOwner = player.inventory.items().filter((i) => i.name === 'oak_log').reduce((s, i) => s + i.count, 0);
    await chat('Бульба, принеси 8 брёвен');
    const ownerLogs = () =>
      player.inventory.items().filter((i) => i.name === 'oak_log').reduce((s, i) => s + i.count, 0);
    // ждём именно все 8: pick-up может идти несколькими порциями
    const got = await waitFor(() => (ownerLogs() - beforeOwner >= 8 ? ownerLogs() : false), 180000);
    report(
      '«принеси 8 брёвен» → игрок получил все 8',
      Boolean(got),
      got ? `у игрока ${got}` : `у игрока только ${ownerLogs() - beforeOwner}`,
    );
  }

  // ---- 3. «стой на месте» ----
  {
    const before = botSay.length;
    await chat('стой на месте');
    const said = await waitFor(() => saySince(before).find((t) => /Стою/i.test(t)), 15000);
    report('«стой на месте» → останавливается и отвечает', Boolean(said), said || '');
  }

  // ---- 4. «иди ко мне» ----
  {
    const p = app.mc.bot.entity.position.floored();
    await cmd(`tp ${OWNER} ${p.x + 14} ${p.y} ${p.z + 12}`);
    await sleep(600);
    const before = botSay.length;
    await chat('иди ко мне');
    const near = await waitFor(() => {
      const me = app.mc.bot.entity;
      const owner = player.entity;
      if (!me || !owner) return false;
      return me.position.distanceTo(owner.position) <= 4;
    }, 90000);
    report('«иди ко мне» → подходит к игроку', Boolean(near), saySince(before).slice(-1)[0] || '');
  }

  // ---- 5. Лес далеко: бот должен пойти искать, а не сказать «рядом нет» ----
  {
    const p = app.mc.bot.entity.position.floored();
    // убираем деревья арены, чтобы рядом реально ничего не было
    await cmd(`fill ${p.x - 26} ${p.y - 1} ${p.z - 26} ${p.x + 26} ${p.y + 8} ${p.z + 26} minecraft:air`);
    await cmd('kill @e[type=item]');
    await cmd(`clear ${BOT_NAME}`);
    // по одному дубу в каждую сторону: 40 и 62 блока (вне радиуса ближнего поиска)
    const far = [[45, 0], [0, 45], [-45, 0], [0, -45], [70, 0], [0, 70], [-70, 0], [0, -70]];
    for (const [dx, dz] of far) {
      const x = p.x + dx;
      const z = p.z + dz;
      for (let y = 0; y < 5; y += 1) await cmd(`setblock ${x} ${p.y + y} ${z} oak_log`);
    }
    await sleep(1200);
    const before = botSay.length;
    const startPos = app.mc.bot.entity.position.clone();
    await chat('добуть 2 бревна');
    const got = await waitFor(() => inventoryCount('oak_log') >= 2, 180000);
    const moved = app.mc.bot.entity.position.distanceTo(startPos);
    report(
      'лес далеко → идёт и ищет, а не сдаётся',
      Boolean(got) && moved > 20,
      got ? `добыл ${inventoryCount('oak_log')}, прошёл ${moved.toFixed(0)} блоков` : `брёвен нет, прошёл ${moved.toFixed(0)} блоков`,
    );
    await sleep(1500);
    const replies = saySince(before).join(' | ');
    report(
      'не врёт про выключенный мозг, когда Ollama на связи',
      !/мозг на Ollama выключен|Ollama недоступн/i.test(replies),
      replies.slice(0, 120) || 'молчал',
    );
  }

  // ---- 6. «убей корову» — это охота, а не «врагов рядом нет» ----
  {
    const p = app.mc.bot.entity.position.floored();
    await cmd(`tp ${OWNER} ${p.x + 2} ${p.y} ${p.z}`);
    await cmd('difficulty easy');
    await cmd(`summon cow ${p.x + 6} ${p.y} ${p.z + 4}`);
    await sleep(900);
    const before = app.mc.bot.inventory.items().filter((i) => /beef|leather/.test(i.name)).reduce((s, i) => s + i.count, 0);
    const beforeSay = botSay.length;
    await chat('убей корову');
    const got = await waitFor(() => {
      const now = app.mc.bot.inventory.items().filter((i) => /beef|leather/.test(i.name)).reduce((s, i) => s + i.count, 0);
      return now > before ? now : false;
    }, 120000);
    report(
      '«убей корову» → корова убита, дроп подобран',
      Boolean(got),
      got ? `говядина/кожа: ${got}` : `не вышло: ${saySince(beforeSay).slice(-1)[0] || 'молчал'}`,
    );
    await cmd('difficulty peaceful');
    await cmd('kill @e[type=cow]');
  }

  // ---- 7. Вывод серверной команды не должен становиться задачей ----
  {
    await sleep(2500); // даём договорить ответ на предыдущий шаг
    const beforeReplies = botSay.length;
    const tasksBefore = app.memory.data.tasks ? app.memory.data.tasks.length : 0;
    await chat("Set bulbaking's game mode to Survival Mode]");
    await sleep(6000);
    const newReplies = saySince(beforeReplies);
    const tasksAfter = app.memory.data.tasks ? app.memory.data.tasks.length : 0;
    report(
      'вывод серверных команд игнорируется',
      newReplies.length === 0 && tasksAfter === tasksBefore,
      newReplies.length ? newReplies.join(' | ') : 'тишина',
    );
  }

  // ---- 8. Вопрос о состоянии — короткая сводка, не дамп ----
  {
    const before = botSay.length;
    await chat('где ты?');
    const answer = await waitFor(() => saySince(before).find((t) => t && t.length > 0), 20000);
    const dump = answer && /Враги:|Животные:|База:|В руке:/i.test(answer);
    report('«где ты?» → короткий ответ без дампа состояния', Boolean(answer) && !dump, String(answer || '').slice(0, 90));
  }

  await cmd(`clear ${BOT_NAME}`);
  player.quit();
  await rcon.end().catch(() => {});
  mock.close();
  await app.mc.stop().catch(() => {});

  const failed = results.filter((r) => !r.ok);
  console.log('\n===================');
  console.log(`Пройдено: ${results.length - failed.length}/${results.length}`);
  if (failed.length) {
    console.log('Провалы:');
    for (const item of failed) console.log(`  - ${item.name}`);
    process.exitCode = 1;
  } else {
    console.log('Все сценарии чата пройдены ✅');
  }
  setTimeout(() => process.exit(process.exitCode || 0), 500);
}

main().catch((error) => {
  console.error('Тест чата упал:', error.stack || error.message);
  process.exit(1);
});
