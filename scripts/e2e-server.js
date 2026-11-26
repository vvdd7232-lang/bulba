'use strict';

/**
 * Живой интеграционный тест против настоящего Minecraft-сервера 1.21.11.
 *
 * Требуется:
 *  - сервер Minecraft 1.21.11 на localhost:25565 (online-mode=false);
 *  - желательно RCON (rcon.port/rcon.password) для подготовки мира: деревья, уголь, корова, зомби.
 *
 * Запуск: npm run test:e2e
 * Переменные: MC_HOST, MC_PORT, E2E_BOT_NAME, E2E_OWNER, E2E_RCON_PORT, E2E_RCON_PASSWORD
 *
 * Проверяет: вход, движение, добычу дерева, крафт верстака, деревянной и каменной кирки
 * (включая прокопку шахты), факелы, передачу предмета второму игроку, охоту и бой.
 */

const os = require('os');
const path = require('path');
const mineflayer = require('mineflayer');
const { loadConfig } = require('../src/config');
const { createLogger } = require('../src/logger');
const { Memory } = require('../src/memory');
const { Planner } = require('../src/planner');
const { World } = require('../src/world');
const { Actions } = require('../src/actions');
const { MinecraftManager } = require('../src/minecraft');
const { withTimeout, sleep, ruLabel, CancelToken } = require('../src/utils');

const OWNER = process.env.E2E_OWNER || 'Steve';
const RCON_PORT = Number(process.env.E2E_RCON_PORT || 25575);
const RCON_PASSWORD = process.env.E2E_RCON_PASSWORD || 'bulba';

function onceEvent(emitter, event, timeoutMs, label) {
  return withTimeout(new Promise((resolve) => emitter.once(event, resolve)), timeoutMs, label);
}

async function main() {
  // Жёсткий предохранитель: тест не должен висеть дольше 13 минут.
  const watchdog = setTimeout(() => {
    console.error('E2E: общий таймаут 13 минут — аварийный выход');
    process.exit(3);
  }, 780000);
  if (watchdog.unref) watchdog.unref();

  const config = loadConfig();
  config.username = process.env.E2E_BOT_NAME || 'bulba_e2e';
  const logger = createLogger(process.env.BULBA_LOG_LEVEL || 'info');

  const memory = new Memory(path.join(os.tmpdir(), `bulba-e2e-${Date.now()}.json`), logger);
  memory.load();
  memory.setOwner(OWNER, 'e2e-тест');

  const mcData = require('minecraft-data')(config.version);
  const planner = new Planner(mcData, logger);
  const mc = new MinecraftManager({ config, logger, memory });
  const world = new World({ mc, mcData, memory, planner, config, logger });
  const actions = new Actions({ mc, world, planner, memory, mcData, config, logger });

  console.log(`\nE2E: сервер ${config.host}:${config.port}, бот ${config.username}, владелец ${OWNER}`);
  await mc.start();
  if (!(await mc.waitSpawn(90000))) throw new Error('бот не смог зайти на сервер (проверь, что сервер запущен)');
  logger.info('Бот на позиции %s', mc.bot.entity.position);

  // Второй игрок — «владелец», чтобы проверить передачу предметов
  const ownerBot = mineflayer.createBot({
    host: config.host,
    port: config.port,
    username: OWNER,
    auth: 'offline',
    version: config.version,
  });
  let ownerInGame = false;
  try {
    await onceEvent(ownerBot, 'spawn', 45000, 'вход владельца');
    ownerInGame = true;
  } catch (error) {
    logger.warn('Владелец не подключился: %s (тест передачи будет пропущен)', error.message);
  }

  // RCON — подготовка мира
  let rcon = null;
  try {
    const { Rcon } = require('rcon-client');
    rcon = await Rcon.connect({ host: config.host, port: RCON_PORT, password: RCON_PASSWORD, timeout: 5000 });
    logger.info('RCON подключён');
  } catch (error) {
    logger.warn('RCON недоступен (%s). Мир не подготовлен: тесты дерева/угля/охоты могут упасть.', error.message);
  }
  const cmd = async (command) => {
    if (!rcon) return null;
    try {
      return await rcon.send(command);
    } catch (error) {
      logger.warn('RCON «%s»: %s', command, error.message);
      return null;
    }
  };

  const pos = mc.bot.entity.position.floored();
  await cmd('gamerule doDaylightCycle false');
  await cmd('time set day');
  await cmd('weather clear');
  await cmd('gamerule doMobSpawning false');
  // В плоском мире 1.21.x в «слизневых» чанках спавнятся слизни — они мешают тесту.
  await cmd('difficulty peaceful');
  for (const mob of ['slime', 'zombie', 'skeleton', 'spider', 'creeper', 'enderman', 'witch']) {
    await cmd(`kill @e[type=${mob}]`);
  }
  await cmd(`tp ${config.username} ${pos.x} ${pos.y} ${pos.z}`);
  await cmd(`tp ${OWNER} ${pos.x + 3} ${pos.y} ${pos.z}`);

  // Лес: три дерева по 5 брёвен (боту нужно ~3 бревна на инструменты)
  const trees = [[2, 0], [-4, 2], [3, -4]];
  for (const [dx, dz] of trees) {
    for (let i = 0; i < 5; i += 1) await cmd(`setblock ${pos.x + dx} ${pos.y + i} ${pos.z + dz} oak_log`);
    for (const [lx, ly, lz] of [[0, 5, 0], [1, 4, 0], [-1, 4, 0], [0, 4, 1], [0, 4, -1], [1, 5, 0], [-1, 5, 0]]) {
      await cmd(`setblock ${pos.x + dx + lx} ${pos.y + ly} ${pos.z + dz + lz} oak_leaves`);
    }
  }
  // Чистим состояние прошлых прогонов: иначе шаги «проходят» на старом инвентаре,
  // а бот может прийти с 2 хп после прошлой смерти.
  await cmd(`clear ${config.username}`);
  await cmd(`clear ${OWNER}`);
  await cmd(`effect give ${config.username} minecraft:instant_health 1 10`);
  await cmd(`effect give ${config.username} minecraft:saturation 10 5`);
  await cmd(`gamemode survival ${config.username}`);
  await sleep(400);
  await cmd(`give ${config.username} coal 8`);
  await sleep(800);

  const results = [];
  async function step(name, fn, timeoutMs = 180000, optional = false) {
    const started = Date.now();
    const token = new CancelToken();
    logger.info('E2E ▶ %s', name);
    if (!(await mc.waitSpawn(30000))) throw new Error('бот не в игре — соединение потеряно');
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        token.cancel(`таймаут шага «${name}»`);
        actions.stop('таймаут теста').catch(() => {});
        reject(new Error(`таймаут шага (${Math.round(timeoutMs / 1000)} с)`));
      }, timeoutMs);
    });
    try {
      const result = await Promise.race([Promise.resolve().then(() => fn(token)), timeout]);
      results.push({ name, ok: true, ms: Date.now() - started, optional });
      logger.info('E2E ✓ %s (%d с)', name, Math.round((Date.now() - started) / 1000));
      return result;
    } catch (error) {
      token.cancel(`шаг «${name}» прерван`);
      actions.stop('шаг прерван').catch(() => {});
      results.push({ name, ok: false, error: error.message, ms: Date.now() - started, optional });
      logger.warn('E2E ✗ %s: %s', name, error.message);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  const inv = () => {
    if (!mc.bot || !mc.bot.inventory) return 'нет соединения';
    const counts = new Map();
    for (const item of mc.bot.inventory.items()) counts.set(item.name, (counts.get(item.name) || 0) + item.count);
    return [...counts.entries()].map(([name, count]) => `${name}×${count}`).join(', ') || 'пусто';
  };

  await step('Состояние мира читается', async () => {
    const state = await actions.state();
    if (!state.connected) throw new Error('нет соединения');
    logger.info('Позиция %j, hp %s, еда %s', state.position, state.health, state.food);
    logger.info('Инвентарь: %s', inv());
    return state;
  }, 30000);

  await step('Добыча дерева (mineflayer-collectblock)', async (token) => {
    const result = await actions.mineBlock({ block: 'oak_log', count: 3 }, token);
    logger.info('Инвентарь: %s', inv());
    if (!result.ok) throw new Error(result.note || 'не добыл');
    return result;
  }, 120000);

  await step('Крафт верстака', async (token) => {
    const result = await actions.obtainItem({ item: 'crafting_table', count: 1 }, token);
    logger.info('Инвентарь: %s', inv());
    return result;
  }, 120000);

  await step('Добыча камня и крафт каменной кирки (с шахтой)', async (token) => {
    const result = await actions.obtainItem({ item: 'stone_pickaxe', count: 1 }, token);
    logger.info('Инвентарь: %s', inv());
    return result;
  }, 420000);

  await step('Плавка железа в печи (сырое железо → слитки)', async (token) => {
    await cmd(`give ${config.username} minecraft:raw_iron 3`);
    await cmd(`give ${config.username} minecraft:coal 2`);
    await cmd(`give ${config.username} minecraft:cobblestone 8`);
    await sleep(800);
    const result = await actions.obtainItem({ item: 'iron_ingot', count: 3 }, token);
    logger.info('Инвентарь после плавки: %s', inv());
    if (!result || (result.have || 0) < 3) throw new Error(`слитков мало: ${result && result.have}`);
    return result;
  }, 420000);

  await step('Крафт факелов (уголь выдан)', async (token) => {
    const result = await actions.obtainItem({ item: 'torch', count: 4 }, token);
    logger.info('Инвентарь: %s', inv());
    return result;
  }, 180000);

  await step('Крафт каменного меча', async (token) => {
    const result = await actions.obtainItem({ item: 'stone_sword', count: 1 }, token);
    logger.info('Инвентарь: %s', inv());
    return result;
  }, 240000);

  await step('Сопровождение игрока', async (token) => {
    if (!ownerInGame) throw new Error('владелец не в игре');
    const p = mc.bot.entity.position.floored();
    await cmd(`tp ${OWNER} ${p.x + 12} ${p.y} ${p.z + 10}`);
    await sleep(800);
    await actions.goTo({ player: OWNER, follow: true, distance: 2 }, token);
    let best = Infinity;
    for (let i = 0; i < 70; i += 1) {
      await sleep(400);
      if (!mc.ready || !mc.bot.entity) break;
      const target = mc.bot.players && mc.bot.players[OWNER] && mc.bot.players[OWNER].entity;
      if (!target) continue;
      const dist = mc.bot.entity.position.distanceTo(target.position);
      if (Number.isFinite(dist)) best = Math.min(best, dist);
      if (best <= 4) break;
    }
    await actions.stop('конец проверки сопровождения');
    if (!(best <= 4)) throw new Error(`не подошёл к игроку (лучшая дистанция ${best.toFixed(1)})`);
    logger.info('Подошёл к игроку на %s блока', best.toFixed(1));
  }, 90000, true);

  if (ownerInGame) {
    await step('Передача предмета игроку (меч владельцу)', async (token) => {
      const result = await actions.giveItem({ item: 'stone_sword', count: 1, player: OWNER }, token);
      let ownerHas = false;
      for (let i = 0; i < 25; i += 1) {
        if (ownerBot.inventory && ownerBot.inventory.items().some((it) => it.name === 'stone_sword')) {
          ownerHas = true;
          break;
        }
        await sleep(300);
      }
      if (!ownerHas) throw new Error('владелец не получил меч');
      return result;
    }, 150000);
  } else {
    results.push({ name: 'Передача предмета игроку', ok: false, optional: true, error: 'владелец не в игре' });
  }

  await step('Охота на корову', async (token) => {
    const p = mc.bot.entity.position.floored();
    await cmd(`summon cow ${p.x + 6} ${p.y} ${p.z - 3}`);
    await sleep(1000);
    const result = await actions.hunt({ count: 1 }, token);
    logger.info('Инвентарь: %s', inv());
    return result;
  }, 120000, true);

  await step('Бой с зомби', async (token) => {
    const p = mc.bot.entity.position.floored();
    await cmd('difficulty easy');
    await cmd(`summon zombie ${p.x + 3} ${p.y} ${p.z + 1}`);
    await sleep(1000);
    const result = await actions.attack({}, token);
    if (mc.bot.health <= 0) throw new Error('бот погиб в бою');
    return result;
  }, 90000, true);

  await step('Еда (мясо после охоты)', async (token) => {
    return actions.eatFood(token);
  }, 60000, true);

  await cmd('difficulty peaceful');
  await cmd('kill @e[type=zombie]');

  // ---------- Итог ----------
  console.log('\n================ E2E РЕЗУЛЬТАТ ================');
  for (const item of results) {
    const mark = item.ok ? '✅' : item.optional ? '⚠️ ' : '❌';
    console.log(`${mark} ${item.name} — ${item.ok ? `${Math.round(item.ms / 1000)} с` : item.error}`);
  }
  const hardFailed = results.filter((r) => !r.ok && !r.optional);
  console.log(`\nОбязательные: ${results.filter((r) => !r.optional && r.ok).length}/${results.filter((r) => !r.optional).length}`);
  console.log('Итоговый инвентарь:', inv());

  try {
    if (rcon) await rcon.end();
  } catch (_) {
    /* ignore */
  }
  try {
    if (ownerBot) ownerBot.quit('e2e закончен');
  } catch (_) {
    /* ignore */
  }
  await mc.stop();
  memory.close();

  if (hardFailed.length > 0) {
    console.error('Есть обязательные провалы:', hardFailed.map((r) => r.name).join('; '));
    process.exitCode = 1;
  } else {
    console.log('Обязательные проверки пройдены ✅');
  }
  setTimeout(() => process.exit(hardFailed.length > 0 ? 1 : 0), 500);
}

main().catch((error) => {
  console.error('E2E упал:', error.stack || error.message);
  setTimeout(() => process.exit(1), 500);
});
