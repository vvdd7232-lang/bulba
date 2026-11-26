'use strict';

/** Живые препятствия, не пустая площадка. Только отдельный мир: очищает x=490..550, z=490..510, y=116..128. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Rcon } = require('rcon-client');
const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { loadConfig } = require('../src/config');
const { createLogger } = require('../src/logger');
const { Memory } = require('../src/memory');
const { MinecraftManager } = require('../src/minecraft');
const { World } = require('../src/world');
const { Planner } = require('../src/planner');
const { Actions } = require('../src/actions');
const { CancelToken, sleep, withTimeout } = require('../src/utils');

async function main() {
  const config = loadConfig();
  Object.assign(config, { host: process.env.MC_HOST || '127.0.0.1', port: Number(process.env.MC_PORT || 25577),
    server: null, version: '1.21.11', username: 'bulba_nav', auth: 'offline', joinCommands: [], owner: null });
  config.follow.enabled = false;
  const logger = createLogger(process.env.BULBA_LOG_LEVEL || 'info');
  const memory = new Memory(path.join(os.tmpdir(), `bulba-nav-${process.pid}.json`), logger);
  const mcData = require('minecraft-data')(config.version);
  const planner = new Planner(mcData, logger);
  const mc = new MinecraftManager({ config, logger, memory });
  const world = new World({ mc, mcData, memory, planner, config, logger });
  const actions = new Actions({ mc, world, planner, memory, config, mcData, logger });
  const rcon = await Rcon.connect({ host: config.host, port: Number(process.env.E2E_RCON_PORT || 25579),
    password: process.env.E2E_RCON_PASSWORD || 'bulba', timeout: 6000 });
  const cmd = (text) => rcon.send(text);
  const report = { version: '1.21.11', at: new Date().toISOString(), tests: [] };
  const watchdog = setTimeout(() => { actions.stop('таймаут теста').catch(() => {}); mc.stop(); process.exitCode = 1; }, 240000);
  const tp = async (x, z, y = 121) => {
    actions._stopMovement();
    await cmd(`tp ${config.username} ${x + 0.5} ${y} ${z + 0.5}`);
    await sleep(450);
    assert(mc.bot.entity.position.distanceTo(new Vec3(x + 0.5, y, z + 0.5)) < 1, 'клиент не подтвердил телепорт');
  };
  const wall = async (door = false) => {
    await cmd('fill 508 121 493 508 124 507 stone');
    if (door) {
      await cmd('setblock 508 121 500 oak_door[facing=east,half=lower,open=false]');
      await cmd('setblock 508 122 500 oak_door[facing=east,half=upper,open=false]');
    }
    await sleep(200);
  };
  const verifyWall = async (door = false) => {
    for (let y = 121; y <= 124; y += 1) for (let z = 493; z <= 507; z += 1) {
      const name = door && z === 500 && y <= 122 ? 'oak_door' : 'stone';
      assert(/Test passed/.test(await cmd(`execute if block 508 ${y} ${z} ${name}`)), `испорчена стена: 508 ${y} ${z}`);
    }
  };
  let caseIndex = 0;
  const selected = process.env.NAV_CASES ? new Set(process.env.NAV_CASES.split(',').map(Number)) : null;
  const run = async (name, fn) => {
    caseIndex += 1;
    if (selected && !selected.has(caseIndex)) return;
    const token = new CancelToken();
    const start = Date.now();
    console.log(`NAV START ${name}`);
    try {
      const detail = await withTimeout(fn(token), 40000, name);
      const result = { name, ok: true, ms: Date.now() - start, detail };
      report.tests.push(result);
      console.log(`NAV PASS ${name}: ${result.ms} мс ${JSON.stringify(detail || {})}`);
    } catch (error) {
      report.tests.push({ name, ok: false, ms: Date.now() - start, error: error.stack || error.message });
      console.error(`NAV FAIL ${name}: ${error.stack || error.message}`);
      process.exitCode = 1;
    } finally {
      token.cancel('шаг теста завершён');
      actions._stopMovement();
    }
  };
  try {
    await cmd('forceload add 490 490 550 510');
    await mc.start();
    assert(await mc.waitSpawn(45000), 'бот не вошёл на сервер');
    if (process.env.NAV_TRACE === '1') {
      mc.bot.on('path_reset', (reason) => console.log(`TRACE reset ${reason} ${mc.bot.entity.position}`));
      mc.bot.on('path_update', (result) => console.log(`TRACE path ${result.status} ${JSON.stringify(result.path.slice(0, 8).map((p) => ({ x: p.x, y: p.y, z: p.z, use: p.toPlace })))}`));
      mc.bot.on('blockUpdate', (before, after) => {
        if (after && /_door$/.test(after.name)) console.log(`TRACE door ${after.position} ${JSON.stringify(before && before.getProperties())} -> ${JSON.stringify(after.getProperties())}`);
      });
      const activate = mc.bot.activateBlock.bind(mc.bot);
      mc.bot.activateBlock = async (b, ...args) => {
        console.log(`TRACE activate ${b.name} ${b.position} from ${mc.bot.entity.position}`);
        return activate(b, ...args);
      };
    }
    await cmd('difficulty peaceful');
    await cmd('time set day');
    await cmd('fill 490 116 490 550 120 510 stone');
    await cmd('fill 490 121 490 550 128 510 air');
    await tp(502, 500);
    await withTimeout(mc.bot.waitForChunksToLoad(), 10000, 'чанки');
    await cmd(`gamemode survival ${config.username}`);
    await cmd(`clear ${config.username}`);
    for (const [name, count] of [['iron_axe', 1], ['iron_pickaxe', 1], ['iron_shovel', 1], ['dirt', 24], ['oak_planks', 80]]) await cmd(`give ${config.username} ${name} ${count}`);
    await sleep(300);

    await run('обход стены без её разрушения', async (token) => {
      await wall(); await tp(502, 500);
      const travel = await actions._travelTo(new goals.GoalBlock(514, 121, 500), 20000, token, 'обойти стену');
      assert(travel.ok, `не дошёл: ${JSON.stringify(travel)}`);
      await verifyWall();
      return travel;
    });

    await run('добыча трёх брёвен за стеной', async (token) => {
      await wall(); await tp(502, 500);
      for (let y = 121; y <= 123; y += 1) await cmd(`setblock 514 ${y} 500 oak_log`);
      await sleep(200);
      const result = await actions.mineBlock({ block: 'oak_log', count: 3, radius: 24 }, token);
      assert.strictEqual(result.mined, 3, `не добыл ровно три: ${JSON.stringify(result)}`);
      assert((world.inventoryCounts().get('oak_log') || 0) >= 3, `брёвна не подобраны: ${JSON.stringify({ result, logs: world.inventoryCounts().get('oak_log'), items: Object.values(mc.bot.entities).filter((e) => e.name === 'item').map((e) => ({ id: e.id, pos: e.position })) })}`);
      await verifyWall();
      return { mined: result.mined, received: result.received };
    });

    await run('установка блока с другой стороны стены', async (token) => {
      await wall(); await cmd('setblock 514 121 500 air'); await tp(502, 500);
      const result = await actions.placeBlocks({ block: 'oak_planks', positions: [{ x: 514, y: 121, z: 500 }] }, token);
      assert.strictEqual(result.placed, 1);
      assert(/Test passed/.test(await cmd('execute if block 514 121 500 oak_planks')));
      await verifyWall();
      return { placed: result.placed };
    });

    await run('проход через закрытую деревянную дверь', async (token) => {
      await wall(true); await tp(505, 500);
      const result = await actions._travelTo(new goals.GoalBlock(511, 121, 500), 18000, token, 'пройти в дверь');
      assert(result.ok, JSON.stringify(result));
      await verifyWall(true);
      assert(/Test passed/.test(await cmd('execute if block 508 121 500 oak_door[open=true]')), 'дверь не открыта');
      return result;
    });

    await run('недоступный блок запоминается без повторного поиска', async (token) => {
      await cmd('fill 522 120 496 526 125 500 bedrock');
      await cmd('fill 523 121 497 525 124 499 air');
      await cmd('setblock 524 121 498 oak_log');
      await tp(520, 498); await sleep(150);
      const block = mc.bot.blockAt(new Vec3(524, 121, 498));
      const start = Date.now();
      assert.strictEqual(await actions._digFar(block, token), false);
      const firstMs = Date.now() - start;
      const firstRoute = actions.navigation.lastRoute;
      assert(actions._blockCooling(block.position), 'нет памяти недоступного блока');
      const repeatStart = Date.now();
      assert.strictEqual(await actions._digFar(block, token), false);
      const repeatMs = Date.now() - repeatStart;
      assert(firstMs < 10000, `первый поиск не ограничен: ${firstMs} мс`);
      assert(repeatMs < 500, `повторно искал путь к той же недоступной цели: ${repeatMs} мс`);
      return { firstMs, repeatMs, firstRoute, cooldown: true };
    });

    await run('обход лавы без потери здоровья', async (token) => {
      await cmd('fill 530 120 497 534 120 503 lava');
      await tp(527, 500);
      const hp = mc.bot.health;
      const travel = await actions._travelTo(new goals.GoalBlock(539, 121, 500), 20000, token, 'обойти лаву');
      assert(travel.ok, JSON.stringify(travel));
      assert(mc.bot.health >= hp, `здоровье упало ${hp} → ${mc.bot.health}`);
      return { ...travel, health: mc.bot.health };
    });

    await run('лестничный спуск с обратным подъёмом', async (token) => {
      await tp(540, 507);
      const start = mc.bot.entity.position.floored();
      actions._shaftToward = start.offset(6, -3, 0);
      const dug = await actions._digShaft(token, 3);
      const depth = start.y - Math.floor(mc.bot.entity.position.y);
      assert(depth >= 3 && dug >= 3, `не спустился: глубина ${depth}, сломано ${dug}`);
      const back = await actions._travelTo(new goals.GoalBlock(start.x, start.y, start.z), 12000, token, 'подняться по своей лестнице');
      assert(back.ok, 'выкопал яму без выхода');
      return { dug, depth, returned: back.ok };
    });

    await run('отмена после телепорта не возобновляет движение', async (token) => {
      await tp(495, 509);
      const trip = actions._travelTo(new goals.GoalBlock(548, 121, 509), 20000, token, 'длинный переход');
      await sleep(250);
      await cmd(`tp ${config.username} 496.5 121 509.5`);
      token.cancel('игрок сказал стой');
      await assert.rejects(trip, (error) => error.name === 'CancelledError');
      await sleep(800);
      assert.strictEqual(mc.bot.pathfinder.goal, null, 'старая цель ожила после отмены');
      const p = mc.bot.entity.position.clone();
      await sleep(500);
      assert(p.distanceTo(mc.bot.entity.position) < 0.2, 'бот пошёл сам после отмены');
      return { stopped: true };
    });
    report.ok = report.tests.every((t) => t.ok);
    console.log(`NAV RESULT ${report.tests.filter((t) => t.ok).length}/${report.tests.length}`);
  } finally {
    clearTimeout(watchdog);
    await actions.stop('тест завершён');
    await mc.stop();
    try { await cmd('forceload remove 490 490 550 510'); } catch (_) { /* сервер уже отключён */ }
    await rcon.end();
    memory.close();
    fs.mkdirSync(path.resolve('test-results'), { recursive: true });
    fs.writeFileSync(path.resolve(process.env.NAV_REPORT || 'test-results/navigation-latest.json'), `${JSON.stringify(report, null, 2)}\n`);
  }
}
main().catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; });
