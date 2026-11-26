'use strict';

/**
 * Короткая живая проверка стройки на отдельном тестовом сервере 1.21.11.
 * Подготавливает площадку 25×25 на y=120, выдаёт материалы и проверяет КАЖДУЮ
 * клетку через RCON, а не только по счётчику бота. Не запускает Ollama.
 *
 * Не запускать в ценном мире: тест очищает площадку, указанную BUILD_X/BUILD_Z.
 * Запуск: npm run test:build
 * Переменные: MC_HOST, MC_PORT, E2E_RCON_PORT, E2E_RCON_PASSWORD,
 * E2E_BOT_NAME, BUILD_X (200), BUILD_Z (200), BUILD_START_INSIDE=1,
 * BUILD_REPORT (путь к JSON).
 */

const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { Vec3 } = require('vec3');
const { Rcon } = require('rcon-client');
const { loadConfig } = require('../src/config');
const { createLogger } = require('../src/logger');
const { MinecraftManager } = require('../src/minecraft');
const { Memory } = require('../src/memory');
const { Planner } = require('../src/planner');
const { World } = require('../src/world');
const { Actions } = require('../src/actions');
const { Life } = require('../src/life');
const { shelterPlan } = require('../src/building');
const { CancelToken, sleep, withTimeout } = require('../src/utils');

async function main() {
  const config = loadConfig();
  config.server = null;
  config.host = process.env.MC_HOST || '127.0.0.1';
  config.port = Number(process.env.MC_PORT || 25577);
  config.username = process.env.E2E_BOT_NAME || 'bulba_build';
  config.auth = 'offline';
  config.version = '1.21.11';
  config.owner = null;
  config.joinCommands = [];
  config.follow.enabled = false;
  config.ownerWatch.enabled = false;
  const logger = createLogger(process.env.BULBA_LOG_LEVEL || 'info');
  const memory = new Memory(path.join(os.tmpdir(), `bulba-build-${process.pid}.json`), logger);
  const mcData = require('minecraft-data')(config.version);
  const planner = new Planner(mcData, logger);
  const mc = new MinecraftManager({ config, logger, memory });
  const world = new World({ mc, mcData, memory, planner, config, logger });
  const actions = new Actions({ mc, world, planner, memory, mcData, config, logger });
  const life = new Life({ mc, world, actions, memory, config, logger, say: (text) => console.log(`CHAT ${text}`) });
  const temporary = new Map();
  const makeStair = actions._makeWorkStair.bind(actions);
  actions._makeWorkStair = async (...args) => {
    const steps = await makeStair(...args);
    for (const step of steps) temporary.set(`${step.position.x},${step.position.y},${step.position.z}`, step.position);
    return steps;
  };
  const token = new CancelToken();
  const x = Number(process.env.BUILD_X || 200);
  const z = Number(process.env.BUILD_Z || 200);
  assert(Number.isSafeInteger(x) && Number.isSafeInteger(z), 'BUILD_X/BUILD_Z должны быть целыми числами');
  const y = 120;
  const plan = shelterPlan({ origin: { x, y, z }, size: 5, height: 3, material: 'oak_planks' });
  const startInside = process.env.BUILD_START_INSIDE === '1';
  const start = startInside
    ? new Vec3(plan.inside.x + 0.5, plan.inside.y, plan.inside.z + 0.5)
    : new Vec3(x - 2.5, y + 1, z - 2.5);
  const report = { version: config.version, startedAt: new Date().toISOString(), expected: plan.total, origin: plan.origin, startInside, checks: [] };
  const watchdog = setTimeout(() => {
    token.cancel('общий таймаут теста стройки');
    mc.stop();
    console.error('BUILD FAIL: общий таймаут 4 минуты');
    process.exitCode = 1;
  }, 240000);
  let rcon = null;
  let forced = false;
  let command = null;
  try {
    rcon = await Rcon.connect({ host: config.host, port: Number(process.env.E2E_RCON_PORT || 25579), password: process.env.E2E_RCON_PASSWORD || 'bulba', timeout: 6000 });
    command = (text) => rcon.send(text);
    await command(`forceload add ${x - 8} ${z - 8} ${x + 16} ${z + 16}`);
    forced = true;
    await mc.start();
    assert(await mc.waitSpawn(45000), 'бот не вошёл в тестовый сервер');
    await command('difficulty peaceful');
    await command('time set day');
    await command('weather clear');
    await command(`fill ${x - 8} ${y + 1} ${z - 8} ${x + 16} ${y + 9} ${z + 16} air`);
    await command(`fill ${x - 8} ${y} ${z - 8} ${x + 16} ${y} ${z + 16} stone`);
    await command(`tp ${config.username} ${start.x} ${start.y} ${start.z}`);
    await sleep(1000);
    assert(mc.bot.entity.position.distanceTo(start) < 3, 'телепорт ещё не подтверждён клиентом');
    await withTimeout(mc.bot.waitForChunksToLoad(), 15000, 'загрузка участка стройки');
    await command(`gamemode survival ${config.username}`);
    await command(`clear ${config.username}`);
    await command(`effect give ${config.username} minecraft:saturation 30 4`);
    await command(`give ${config.username} oak_planks 200`);
    await sleep(400);
    assert(world.inventoryCounts().get('oak_planks') >= 200, 'материалы ещё не пришли в инвентарь');
    console.log(`BUILD план: ${plan.total} клеток, ${plan.phases.length} фаз; режим survival`);

    const verifyServer = async (label) => {
      const missing = [];
      let present = 0;
      const phases = [];
      for (const phase of plan.phases) {
        let count = 0;
        for (const p of phase.positions) {
          const result = await command(`execute if block ${p.x} ${p.y} ${p.z} minecraft:${phase.block}`);
          if (/Test passed/.test(result)) { present += 1; count += 1; }
          else missing.push({ ...p, response: result });
        }
        phases.push({ name: phase.name, present: count, expected: phase.positions.length });
      }
      const check = { label, present, expected: plan.total, phases, missing };
      report.checks.push(check);
      console.log(`BUILD ${label}: сервер подтвердил ${present}/${plan.total}`);
      for (const phase of phases) console.log(`BUILD   ${phase.name}: ${phase.present}/${phase.expected}`);
      assert.strictEqual(missing.length, 0, `${label}: сервер видит пропуски: ${JSON.stringify(missing)}`);
      return check;
    };

    const verifyAccessCleanup = async (label) => {
      const left = [];
      for (const p of temporary.values()) {
        if (!/Test passed/.test(await command(`execute if block ${p.x} ${p.y} ${p.z} air`))) left.push(p);
      }
      assert.strictEqual(left.length, 0, `временные ступени остались: ${JSON.stringify(left)}`);
      assert(Math.abs(mc.bot.entity.position.y - (y + 1)) < 0.2, 'после стройки бот остался на крыше/лесах');
      if (!report.accessCleanup) report.accessCleanup = [];
      report.accessCleanup.push({ label, checked: temporary.size, left: left.length, feetY: mc.bot.entity.position.y });
      console.log(`BUILD ${label}: временных блоков осталось ${left.length}/${temporary.size}, бот на земле`);
    };

    const t0 = Date.now();
    const built = await actions.buildStructure(plan, token);
    report.buildMs = Date.now() - t0;
    report.buildResult = built;
    console.log(`BUILD итог: ${report.buildMs} мс, отчёт ${built.present}/${built.expected}`);
    assert.strictEqual(built.complete, true, `стройка не завершена: ${JSON.stringify(built)}`);
    await sleep(1500);
    await verifyServer('после стройки и ожидания обновлений');
    await verifyAccessCleanup('выход с крыши и уборка лесов');
    const clientCount = life.builtCells(plan).size;
    assert.strictEqual(clientCount, plan.total, 'клиент и сервер расходятся');

    const again = await actions.buildStructure(plan, token);
    assert.strictEqual(again.placed, 0, 'повторный вызов приписал себе старые блоки');
    assert.strictEqual(again.complete, true);
    report.repeated = { placed: again.placed, present: again.present };
    console.log('BUILD повтор готового чертежа: поставлено 0, все клетки сохранены');

    // Две реальные дыры в разных фазах: чиним их, а не строим новый дом.
    const removed = [plan.phases[0].positions[0], plan.phases[3].positions[12]];
    for (const p of removed) await command(`setblock ${p.x} ${p.y} ${p.z} air`);
    await sleep(300);
    const repaired = await actions.buildStructure(plan, token);
    assert.strictEqual(repaired.complete, true);
    assert.strictEqual(repaired.placed, 2, 'достройка должна заменить ровно две отсутствующие клетки');
    report.repaired = { placed: repaired.placed, present: repaired.present };
    await verifyServer('после ремонта двух клеток');
    await verifyAccessCleanup('уборка после ремонта');

    await command(`give ${config.username} oak_door 1`);
    await sleep(250);
    memory.setBase(plan.inside, 'тестовая база');
    memory.setFact('shelter_build', { origin: plan.origin, size: plan.size, height: plan.height, material: 'oak_planks' });
    const finished = await life.buildShelter(life.state(), token);
    assert(memory.getFact('shelter') && memory.getFact('shelter').complete, 'готовый дом не записан в память');
    assert.strictEqual(memory.getFact('shelter_build'), null, 'незавершённая стройка осталась в памяти');
    const door = await command(`execute if block ${plan.door.x} ${plan.door.y} ${plan.door.z} minecraft:oak_door`);
    assert(/Test passed/.test(door), `дверь не установлена: ${door}`);
    report.door = true;
    report.finished = finished.summary;
    await verifyServer('после установки двери');

    // Ночь с видимым врагом за стеной: следующая цель не должна стать прогулкой.
    await command('time set night');
    await command('difficulty normal');
    await command(`tp ${config.username} ${plan.inside.x + 0.5} ${plan.inside.y} ${plan.inside.z + 0.5}`);
    await command(`summon zombie ${plan.door.x + 0.5} ${plan.door.y} ${plan.door.z + 5.5} {NoAI:1b,Tags:["bulba_build_test"]}`);
    await sleep(600);
    assert.strictEqual(life.choose().goal.id, 'night', 'ночью с врагом выбрана не защита');
    const watch = await life.nightWatch(token, { home: plan.inside, maxMs: 2000 });
    assert.strictEqual(life.choose().goal.id, 'night', 'после ожидания ночи бот собрался гулять');
    report.night = { nextGoal: life.choose().goal.id, reason: watch.reason };
    await verifyServer('после ночного ожидания');
    report.ok = true;
    console.log('BUILD PASS: 71/71 по серверу, повтор без двойного счёта, ремонт, дверь, ночь');
  } finally {
    clearTimeout(watchdog);
    token.cancel('тест завершён');
    if (rcon) {
      try {
        await command('kill @e[tag=bulba_build_test]');
        await command('difficulty peaceful');
        await command('time set day');
        if (forced) await command(`forceload remove ${x - 8} ${z - 8} ${x + 16} ${z + 16}`);
      } catch (_) { /* сервер мог уже отключиться */ }
    }
    try { await mc.stop(); } catch (_) { /* закрываем также неудачный вход */ }
    if (rcon) await rcon.end();
    memory.close();
    report.finishedAt = new Date().toISOString();
    if (process.env.BUILD_REPORT) {
      const filename = path.resolve(process.env.BUILD_REPORT);
      fs.mkdirSync(path.dirname(filename), { recursive: true });
      fs.writeFileSync(filename, `${JSON.stringify(report, null, 2)}\n`);
    }
  }
}

main().catch((error) => {
  console.error(`BUILD FAIL: ${error.stack || error.message}`);
  process.exitCode = 1;
});
