'use strict';

const assert = require('assert');
const { EventEmitter } = require('events');
const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { Navigator, SafeMovements, profileMovements, normalizeDoorPath } = require('../src/navigation');
const spatial = require('../src/spatial');
const { Actions } = require('../src/actions');
const { CancelToken, sleep } = require('../src/utils');

function geometry(mcData) {
  const cells = new Map();
  const bot = new EventEmitter();
  bot.registry = mcData;
  bot.world = {};
  bot.game = { minY: -64, height: 384 };
  bot.inventory = { items: () => [] };
  bot.entities = {};
  bot.entity = { position: new Vec3(0.5, 65, 0.5), height: 1.8, width: 0.6, eyeHeight: 1.62, onGround: true };
  bot.blockAt = (pos) => {
    const p = pos.floored();
    const value = cells.get(spatial.key(p));
    if (value === null) return null;
    const name = typeof value === 'string' ? value : value && value.name || (p.y <= 64 ? 'stone' : 'air');
    const type = mcData.blocksByName[name].id;
    const empty = /^(air|cave_air|void_air|lava|water)$/.test(name);
    return { name, type, id: type, stateId: type, position: p,
      boundingBox: empty ? 'empty' : 'block', shapes: empty ? [] : [[0, 0, 0, 1, 1, 1]],
      diggable: !empty && name !== 'bedrock', getProperties: () => typeof value === 'object' && value ? value.props || {} : {} };
  };
  return { bot, cells };
}

function controller(silent, onGoal) {
  const bot = new EventEmitter();
  bot.entity = { position: new Vec3(0.5, 65, 0.5), onGround: true };
  bot.blockAt = () => null;
  bot.clearControlStates = () => {};
  const base = { exclusionAreasStep: [], exclusionAreasPlace: [], exclusionAreasBreak: [], blocksToAvoid: new Set(), canDig: true, maxDropDown: 4 };
  const calls = [];
  bot.pathfinder = { movements: base, goal: null, setMovements(m) { this.movements = m; },
    setGoal(goal, dynamic) { this.goal = goal; calls.push({ goal, dynamic }); if (goal && onGoal) onGoal(bot, goal); },
    isMining: () => false, isBuilding: () => false };
  const nav = new Navigator({ getBot: () => bot, logger: silent,
    config: { navigation: { stuckMs: 400, maxReplans: 1, noPathGraceMs: 20 } } });
  return { bot, nav, base, calls };
}

async function runNavigationTests({ test, mcData, silent }) {
  await test('блок за стеной не доступен даже в двух блоках от глаз', () => {
    const { bot, cells } = geometry(mcData);
    cells.set('1,65,0', 'stone'); cells.set('1,66,0', 'stone');
    cells.set('2,65,0', 'oak_log');
    assert.strictEqual(spatial.digFaces(bot, bot.blockAt(new Vec3(2, 65, 0))).length, 0);
  });
  await test('доступная грань пола видна без ложного canSeeBlock', () => {
    const { bot } = geometry(mcData);
    assert(spatial.digFaces(bot, bot.blockAt(new Vec3(0, 64, 0))).length > 0);
  });
  await test('дальность измеряется до видимой грани, а не до угла блока', () => {
    const { bot, cells } = geometry(mcData);
    cells.set('4,65,0', 'oak_log');
    assert(spatial.digFaces(bot, bot.blockAt(new Vec3(4, 65, 0))).length > 0);
  });
  await test('стройка не кликает закрытую стеной опору', () => {
    const { bot, cells } = geometry(mcData);
    cells.set('1,65,0', 'stone'); cells.set('1,66,0', 'stone');
    assert.strictEqual(spatial.placeFaces(bot, new Vec3(2, 65, 0)).length, 0);
  });
  await test('пересечение тела с клеткой учитывает ширину, не только floored()', () => {
    const { bot } = geometry(mcData);
    bot.entity.position = new Vec3(0.85, 65, 0.5);
    assert.strictEqual(spatial.bodyOverlaps(bot, new Vec3(1, 65, 0)), true);
  });
  await test('рабочая точка требует пол и два свободных блока', () => {
    const { bot, cells } = geometry(mcData);
    assert(spatial.canStand(bot, new Vec3(2.5, 65, 0.5)));
    cells.set('2,66,0', 'stone');
    assert(!spatial.canStand(bot, new Vec3(2.5, 65, 0.5)));
    cells.delete('2,66,0'); cells.set('2,64,0', null);
    assert(!spatial.canStand(bot, new Vec3(2.5, 65, 0.5)), 'незагруженный чанк принят за пол');
  });
  await test('рабочая точка не выбирается рядом с лавой', () => {
    const { bot, cells } = geometry(mcData);
    cells.set('3,64,0', 'lava');
    assert(!spatial.canStand(bot, new Vec3(2.5, 65, 0.5)));
  });
  await test('для блока за стеной предлагаются разные безопасные подходы', () => {
    const { bot, cells } = geometry(mcData);
    cells.set('4,65,0', 'oak_log');
    for (let z = -2; z <= 2; z += 1) for (let y = 65; y <= 67; y += 1) cells.set(`2,${y},${z}`, 'stone');
    const target = bot.blockAt(new Vec3(4, 65, 0));
    const spots = spatial.workPositions(bot, target);
    assert(spots.length >= 4, 'есть только одна слепая точка');
    for (const p of spots) {
      assert(spatial.canStand(bot, p));
      assert(spatial.digFaces(bot, target, p).length > 0, 'цель не видна с рабочей точки');
    }
    assert(spots.some((p) => p.z < 0) && spots.some((p) => p.z > 1));
    const goal = spatial.workGoal(spots);
    assert(goal instanceof goals.GoalCompositeAny);
  });
  await test('полностью замурованный блок не получает слепой GoalNear', () => {
    const { bot, cells } = geometry(mcData);
    for (let x = 2; x <= 4; x += 1) for (let y = 64; y <= 67; y += 1) for (let z = -1; z <= 1; z += 1) cells.set(`${x},${y},${z}`, 'bedrock');
    cells.set('3,65,0', 'oak_log');
    const target = bot.blockAt(new Vec3(3, 65, 0));
    assert(!spatial.exposed(bot, target));
    assert.strictEqual(spatial.workPositions(bot, target).length, 0);
  });
  await test('скрытая руда уступает открытой поверхности при ранжировании', () => {
    const { bot, cells } = geometry(mcData);
    for (let x = 1; x <= 3; x += 1) for (let y = 64; y <= 67; y += 1) for (let z = -1; z <= 1; z += 1) cells.set(`${x},${y},${z}`, 'stone');
    cells.set('2,65,0', 'iron_ore'); cells.set('5,65,0', 'iron_ore');
    const order = spatial.rankBlocks(bot, [bot.blockAt(new Vec3(2, 65, 0)), bot.blockAt(new Vec3(5, 65, 0))]);
    assert.strictEqual(order.length, 1); assert.strictEqual(order[0].position.x, 5);
  });
  await test('обычная добыча не выкапывает опору под собой и блоки дома', () => {
    const { bot, cells } = geometry(mcData);
    cells.set('2,65,0', 'oak_log');
    const actions = new Actions({ mc: { bot }, world: {}, planner: {}, mcData, logger: silent,
      config: { actions: {} }, memory: { getFact: (k) => k === 'shelter' ? { origin: { x: 2, y: 64, z: 0 }, size: 3, height: 3 } : null } });
    assert(!actions._safeMine(bot.blockAt(new Vec3(0, 64, 0))));
    assert(!actions._safeMine(bot.blockAt(new Vec3(2, 65, 0))));
  });
  await test('память неудачного блока снимается при изменении его окружения', () => {
    const { bot, cells } = geometry(mcData); cells.set('3,65,0', 'oak_log');
    const actions = new Actions({ mc: { bot }, mcData, config: { actions: {} }, logger: silent, memory: {} });
    const p = new Vec3(3, 65, 0);
    actions._rememberBlockFailure(p, 'dig', 'нет пути');
    assert(actions._blockCooling(p));
    cells.set('2,65,0', 'stone');
    assert(!actions._blockCooling(p));
    actions._rememberBlockFailure(p, 'dig', 'нет пути');
    bot.entity.position = bot.entity.position.offset(13, 0, 0);
    assert(!actions._blockCooling(p));
  });
  await test('копание без реального изменения блока не считается добычей', async () => {
    const { bot, cells } = geometry(mcData); cells.set('2,65,0', 'oak_log');
    bot.dig = async () => {};
    const actions = new Actions({ mc: { bot }, mcData, config: { actions: {} }, logger: silent, memory: {} });
    actions._approachBlock = async () => true;
    assert.strictEqual(await actions._digFar(bot.blockAt(new Vec3(2, 65, 0))), false);
    assert(actions._blockCooling(new Vec3(2, 65, 0)));
  });
  await test('исчезнувший чанк после dig() не считается добытым блоком', async () => {
    const { bot, cells } = geometry(mcData); cells.set('2,65,0', 'oak_log');
    bot.dig = async () => cells.set('2,65,0', null);
    const actions = new Actions({ mc: { bot }, mcData, config: { actions: {} }, logger: silent, memory: {} });
    actions._approachBlock = async () => true;
    assert.strictEqual(await actions._digFar(bot.blockAt(new Vec3(2, 65, 0))), false);
  });
  await test('отмена добычи останавливает активный dig(), не ожидая его таймаута', async () => {
    const { bot, cells } = geometry(mcData); cells.set('2,65,0', 'oak_log');
    bot.pathfinder = { movements: {}, setGoal() {}, isMoving: () => false };
    bot.clearControlStates = () => {};
    let abort; let stopped = 0;
    bot.dig = (b) => new Promise((resolve, reject) => { bot.targetDigBlock = b; abort = reject; });
    bot.stopDigging = () => { stopped += 1; bot.targetDigBlock = null; abort(new Error('Digging aborted')); };
    const actions = new Actions({ mc: { bot }, mcData, config: { actions: {} }, logger: silent, memory: {} });
    actions._approachBlock = async () => true;
    const token = new CancelToken();
    const trip = actions._locked(token, () => actions._digFar(bot.blockAt(new Vec3(2, 65, 0)), token));
    const timer = setTimeout(() => token.cancel('стой'), 20);
    try { await assert.rejects(trip, (e) => e.name === 'CancelledError'); }
    finally { clearTimeout(timer); }
    assert.strictEqual(stopped, 1); assert.strictEqual(actions.mutex.locked, false);
    assert.strictEqual(token._handlers.size, 0);
  });
  await test('подбор идёт в клетку предмета, не останавливается за блок до него', async () => {
    const { bot } = geometry(mcData);
    bot.entities[7] = { id: 7, name: 'item', position: new Vec3(2.9, 65.125, 0.9), onGround: true };
    const counts = new Map();
    const actions = new Actions({ mc: { bot }, world: { inventoryCounts: () => new Map(counts) }, mcData,
      config: { actions: {} }, logger: silent, memory: {} });
    actions._travelTo = async (goal) => {
      assert(!goal.isEnd(new Vec3(1, 65, 0)), 'соседняя клетка выдана за подбор');
      assert(goal.isEnd(new Vec3(2, 65, 0)));
      delete bot.entities[7]; counts.set('oak_log', 3);
      return { ok: true };
    };
    assert.strictEqual(await actions._sweepDrops([new Vec3(2, 65, 0)]), 3);
  });
  await test('уборка повторно проверяет временный блок, открывшийся после разбора соседей', async () => {
    const { bot, cells } = geometry(mcData);
    cells.set('2,65,0', 'oak_planks'); cells.set('3,65,0', 'oak_planks');
    const actions = new Actions({ mc: { bot }, mcData, config: { actions: {} }, logger: silent, memory: {} });
    let n = 0;
    actions._travelTo = async () => ({ ok: true });
    actions._sweepDrops = async () => 0;
    actions._digFar = async (b) => {
      n += 1;
      if (n === 1) return false;
      cells.set(spatial.key(b.position), 'air'); return true;
    };
    const steps = [2, 3].map((x) => ({ position: new Vec3(x, 65, 0), name: 'oak_planks' }));
    const r = await actions._removeWorkStairs(steps);
    assert.strictEqual(r.remaining, 0); assert.strictEqual(r.removed, 2); assert.strictEqual(n, 3);
  });
  await test('профиль движения не портит настройки и исключения родителя', () => {
    const { bot } = geometry(mcData);
    const parent = { canDig: true, allow1by1towers: true, maxDropDown: 4,
      exclusionAreasStep: [], exclusionAreasBreak: [() => 2], exclusionAreasPlace: [], blocksToAvoid: new Set() };
    const p = profileMovements(parent, bot);
    assert.strictEqual(p.canDig, false); assert.strictEqual(p.allow1by1towers, false);
    assert.strictEqual(p.scafoldingBlocks.length, 0); assert.strictEqual(p.maxDropDown, 2);
    assert.strictEqual(parent.canDig, true); assert.strictEqual(parent.exclusionAreasStep.length, 0);
    assert.notStrictEqual(parent.exclusionAreasBreak, p.exclusionAreasBreak);
  });
  await test('деревянная дверь получает действие открытия, не разлом стены', () => {
    const { bot, cells } = geometry(mcData);
    cells.set('1,65,0', { name: 'oak_door', props: { half: 'lower', open: false } });
    cells.set('1,66,0', { name: 'oak_door', props: { half: 'upper', open: false } });
    const m = new SafeMovements(bot);
    const Move = require('mineflayer-pathfinder/lib/move');
    const next = m.getNeighbors(new Move(0, 65, 0, 0, 0)).find((p) => p.x === 1 && p.y === 65 && p.z === 0);
    assert(next, 'A* не умеет пройти дверь');
    assert(next.toPlace.some((p) => p.useOne));
    assert.strictEqual(next.remainingBlocks, 0, 'открытие двери списало строительный блок');
    assert.strictEqual(next.toBreak.length, 0);
  });
  await test('диагональный маршрут открывает дверь в пересекаемом углу', () => {
    const { bot, cells } = geometry(mcData);
    cells.set('1,65,0', { name: 'oak_door', props: { half: 'lower', open: false } });
    cells.set('1,66,0', { name: 'oak_door', props: { half: 'upper', open: false } });
    const m = new SafeMovements(bot);
    const Move = require('mineflayer-pathfinder/lib/move');
    const next = m.getNeighbors(new Move(0, 65, 0, 0, 0)).find((p) => p.x === 1 && p.y === 65 && p.z === 1);
    assert(next); assert(next.toPlace.some((p) => p.useOne && p.x === 1 && p.z === 0));
    assert.strictEqual(next.remainingBlocks, 0);
  });
  await test('узел прохода через дверь не поднимается на верх тонкой створки', () => {
    const { bot, cells } = geometry(mcData);
    cells.set('1,65,0', { name: 'oak_door', props: { half: 'lower', open: true } });
    cells.set('1,66,0', { name: 'oak_door', props: { half: 'upper', open: true } });
    const path = [new Vec3(1.5, 66, 0.296875), new Vec3(2.5, 65, 0.5)];
    normalizeDoorPath(bot, path);
    assert.deepStrictEqual(path[0], new Vec3(1.5, 65, 0.5));
    assert.deepStrictEqual(path[1], new Vec3(2.5, 65, 0.5));
    normalizeDoorPath(bot, path);
    assert.strictEqual(path[0].y, 65, 'повторная обработка опустила узел ниже пола');
  });
  await test('после открытия двери координаты пути пересчитываются без ожидания застревания', async () => {
    let n = 0;
    const f = controller(silent, (bot, goal) => {
      n += 1;
      if (n === 1) {
        queueMicrotask(() => bot.emit('path_update', { status: 'success', path: [new Vec3(1, 65, 0)] }));
        setTimeout(() => bot.emit('blockUpdate',
          { name: 'oak_door', position: new Vec3(1, 65, 0), getProperties: () => ({ open: false }) },
          { name: 'oak_door', position: new Vec3(1, 65, 0), getProperties: () => ({ open: true }) }), 20);
      } else setTimeout(() => { bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5); }, 20);
    });
    const r = await f.nav.travel(new goals.GoalBlock(4, 65, 0), 3000);
    assert(r.ok); assert.strictEqual(r.restarts, 0); assert(r.ms < 1000);
    assert.strictEqual(n, 2); assert.strictEqual(f.bot.listenerCount('blockUpdate'), 0);
  });
  await test('железная дверь не выдаётся за открываемую деревянную', () => {
    const { bot, cells } = geometry(mcData);
    cells.set('1,65,0', { name: 'iron_door', props: { half: 'lower', open: false } });
    cells.set('1,66,0', { name: 'iron_door', props: { half: 'upper', open: false } });
    const m = new SafeMovements(bot);
    assert.strictEqual(m.getBlock(new Vec3(1, 65, 0), 0, 0, 0).openable, false);
    assert.strictEqual(m.canDig, false);
  });
  await test('статический маршрут не помечается динамическим и не сбрасывается без причины', async () => {
    const f = controller(silent, (bot, goal) => setTimeout(() => { bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5); }, 20));
    const r = await f.nav.travel(new goals.GoalBlock(4, 65, 0), 1000);
    assert(r.ok); assert.strictEqual(r.restarts, 0);
    assert.strictEqual(f.calls.filter((c) => c.goal).length, 1);
    assert.strictEqual(f.calls.find((c) => c.goal).dynamic, false);
    assert.strictEqual(f.bot.pathfinder.movements, f.base);
  });
  await test('достигнутая клетка с закрытой гранью немедленно отвергается', async () => {
    const f = controller(silent);
    const r = await f.nav.travel(new goals.GoalBlock(0, 65, 0), 5000, null, 'проверка грани', { validate: () => false });
    assert(!r.ok); assert.strictEqual(r.reason, 'bad_stance'); assert(r.ms < 500);
  });
  await test('рабочий подход заканчивается, как только появилась видимая грань', async () => {
    const f = controller(silent);
    const r = await f.nav.travel(new goals.GoalBlock(10, 65, 0), 5000, null, 'проверка грани', { validate: () => true, workGoal: true });
    assert(r.ok); assert.strictEqual(r.reason, 'in_reach'); assert(r.ms < 500);
  });
  await test('вход в рабочую клетку не прерывает шаг к её видимому центру', async () => {
    let valid = false;
    const f = controller(silent, (bot, goal) => {
      bot.entity.position = new Vec3(goal.x + 0.01, goal.y, goal.z + 0.01);
      setTimeout(() => { valid = true; }, 150);
    });
    f.bot.pathfinder.isMoving = () => !valid;
    const r = await f.nav.travel(new goals.GoalBlock(2, 65, 0), 3000, null, 'центр клетки', { validate: () => valid, workGoal: true });
    assert(r.ok); assert.strictEqual(f.calls.filter((c) => c.goal).length, 1); assert(r.ms < 1000);
  });
  await test('noPath завершается быстро, без ожидания общего таймаута', async () => {
    const f = controller(silent, (bot) => queueMicrotask(() => bot.emit('path_update', { status: 'noPath', path: [] })));
    const r = await f.nav.travel(new goals.GoalBlock(10, 65, 0), 5000);
    assert(!r.ok); assert.strictEqual(r.reason, 'no_path'); assert(r.ms < 1000);
    assert.strictEqual(f.calls.filter((c) => c.goal).length, 1);
  });
  await test('прыжки на месте не обманывают детектор застревания', async () => {
    const f = controller(silent);
    f.bot.entity.onGround = false;
    const timer = setInterval(() => { f.bot.entity.position.y = f.bot.entity.position.y === 65 ? 66 : 65; }, 40);
    try {
      const r = await f.nav.travel(new goals.GoalBlock(10, 65, 0), 4000);
      assert(!r.ok); assert.strictEqual(r.reason, 'stuck'); assert.strictEqual(r.restarts, 1); assert(r.ms < 2500);
    } finally { clearInterval(timer); }
  });
  await test('перестроение повышает стоимость проблемной клетки вместо повтора того же пути', async () => {
    const f = controller(silent, (bot) => queueMicrotask(() => bot.emit('path_update', { status: 'success', path: [new Vec3(1, 65, 0)], visitedNodes: 12 })));
    let penalty = 0;
    const old = f.bot.pathfinder.setMovements;
    f.bot.pathfinder.setMovements = function (m) {
      penalty = Math.max(penalty, ...(m.exclusionAreasStep || []).map((fn) => fn({ position: new Vec3(1, 65, 0) })));
      return old.call(this, m);
    };
    const r = await f.nav.travel(new goals.GoalBlock(10, 65, 0), 3000);
    assert(!r.ok); assert(penalty >= 30, `стоимость не менялась: ${penalty}`);
  });
  await test('отмена после forcedMove не воскрешает старую цель', async () => {
    const f = controller(silent); const token = new CancelToken();
    const trip = f.nav.travel(new goals.GoalBlock(10, 65, 0), 3000, token);
    f.bot.emit('forcedMove'); token.cancel('стой');
    await assert.rejects(trip, (e) => e.name === 'CancelledError');
    const n = f.calls.filter((c) => c.goal).length;
    await sleep(180);
    assert.strictEqual(f.bot.pathfinder.goal, null);
    assert.strictEqual(f.calls.filter((c) => c.goal).length, n);
    assert.strictEqual(f.bot.listenerCount('path_update'), 0);
    assert.strictEqual(f.bot.pathfinder.movements, f.base);
  });
  await test('старый маршрут не очищает управление нового владельца', async () => {
    const f = controller(silent, (bot, goal) => {
      if (goal.x === 2) setTimeout(() => { bot.entity.position = new Vec3(2.5, 65, 0.5); }, 180);
    });
    const first = f.nav.travel(new goals.GoalBlock(10, 65, 0), 3000).catch((e) => e);
    await sleep(20);
    const second = f.nav.travel(new goals.GoalBlock(2, 65, 0), 3000);
    const old = await first;
    assert.strictEqual(old.name, 'CancelledError');
    assert((await second).ok);
    assert.strictEqual(f.bot.pathfinder.movements, f.base);
  });
  await test('недостаток бюджета поиска не превращается в вечный поиск', async () => {
    const f = controller(silent, (bot) => queueMicrotask(() => bot.emit('path_update', { status: 'timeout', path: [] })));
    const r = await f.nav.travel(new goals.GoalBlock(10, 65, 0), 5000);
    assert(!r.ok); assert.strictEqual(r.reason, 'search_budget'); assert(r.ms < 1000);
  });
}

if (require.main === module) {
  const silent = { debug() {}, info() {}, warn() {}, error() {} };
  let passed = 0; let total = 0;
  runNavigationTests({ mcData: require('minecraft-data')('1.21.11'), silent,
    test: async (name, fn) => { total += 1; try { await fn(); passed += 1; console.log(`✓ ${name}`); }
      catch (e) { console.error(`✗ ${name}: ${e.stack}`); process.exitCode = 1; } } })
    .then(() => console.log(`Навигация: ${passed}/${total}`)).catch((e) => { console.error(e); process.exitCode = 1; });
}
module.exports = { runNavigationTests };
