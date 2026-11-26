'use strict';

const { Movements, goals } = require('mineflayer-pathfinder');
const { Vec3 } = require('vec3');
const { CancelledError, sleep } = require('./utils');
const spatial = require('./spatial');

function woodenDoor(block) {
  return !!block && /_door$/.test(block.name) && block.name !== 'iron_door';
}

/**
 * postProcessPath upstream принимает тонкую дверь за опору и поднимает узел
 * на её верх (включая открытую). Проход должен остаться на полу, по центру.
 * Применяется к уже найденному пути; координаты самого графа A* не меняются.
 */
function normalizeDoorPath(bot, path) {
  for (const point of path || []) {
    const block = bot.blockAt(new Vec3(Math.floor(point.x), Math.floor(point.y), Math.floor(point.z)));
    if (!woodenDoor(block)) continue;
    const props = block.getProperties ? block.getProperties() : {};
    point.x = block.position.x + 0.5;
    point.y = block.position.y - (props.half === 'upper' ? 1 : 0);
    point.z = block.position.z + 0.5;
  }
  return path;
}

/** Явная поддержка деревянных дверей: пройти, открыв, а не прорубить стену рядом. */
class SafeMovements extends Movements {
  constructor(bot) {
    super(bot);
    this.canDig = false;
    this.canOpenDoors = true;
    this.allow1by1towers = false;
    this.allowParkour = false;
    this.maxDropDown = 2;
    this.infiniteLiquidDropdownDistance = false;
    this.scafoldingBlocks = [];
    this.digCost = 5;
    this.placeCost = 8;
    this.liquidCost = 8;
    for (const block of bot.registry.blocksArray) {
      if (spatial.danger(block)) this.blocksToAvoid.add(block.id);
    }
  }

  getBlock(pos, dx, dy, dz) {
    const b = super.getBlock(pos, dx, dy, dz);
    if (woodenDoor(b)) {
      const props = b.getProperties ? b.getProperties() : {};
      b.safe = true;
      b.physical = false;
      b.replaceable = false;
      b.openable = !props.open && props.half !== 'upper';
    }
    return b;
  }

  getNeighbors(node) {
    const neighbors = super.getNeighbors(node);
    for (const next of neighbors) {
      // В upstream useOne вычитается из запаса строительных блоков. Дверь
      // ничего не расходует: отрицательный запас разрешал фантомные леса.
      next.remainingBlocks += next.toPlace.filter((a) => a.useOne).length;
      const probes = [new Vec3(next.x, next.y, next.z)];
      if (next.x !== node.x && next.z !== node.z) {
        // Диагональ пересекает угол двери ещё до входа в конечную клетку.
        probes.push(new Vec3(next.x, node.y, node.z), new Vec3(node.x, node.y, next.z));
      }
      for (const probe of probes) {
        const at = this.bot.blockAt(probe);
        if (!woodenDoor(at)) continue;
        const props = at.getProperties ? at.getProperties() : {};
        if (props.open) continue;
        const p = props.half === 'upper' ? at.position.offset(0, -1, 0) : at.position;
        if (!next.toPlace.some((a) => a.useOne && a.x === p.x && a.y === p.y && a.z === p.z)) {
          next.toPlace.push({ x: p.x, y: p.y, z: p.z, dx: 0, dy: 0, dz: 0, useOne: true });
          next.cost += 1;
        }
      }
    }
    return neighbors;
  }

}

function profileMovements(base, bot, { allowDig = false, protectedBlock = null } = {}) {
  const result = Object.assign(Object.create(Object.getPrototypeOf(base)), base);
  for (const name of ['exclusionAreasBreak', 'exclusionAreasPlace', 'exclusionAreasStep']) result[name] = [...(base[name] || [])];
  result.blocksToAvoid = new Set(base.blocksToAvoid || []);
  result.entityIntersections = {};
  result.canDig = allowDig;
  result.allow1by1towers = false;
  result.scafoldingBlocks = [];
  result.allowParkour = false;
  result.maxDropDown = Math.min(Number(base.maxDropDown) || 2, 2);
  result.infiniteLiquidDropdownDistance = false;
  result.digCost = 5;
  result.placeCost = 8;
  result.liquidCost = 8;
  if (protectedBlock) result.exclusionAreasBreak.push((b) => protectedBlock(b) ? 100 : 0);
  result.exclusionAreasStep.push((b) => {
    if (!b || !b.position) return 0;
    if (spatial.danger(b)) return 100;
    for (const d of spatial.SIDES.slice(1, 5)) {
      const side = bot.blockAt(b.position.plus(d));
      if (side && /^(lava|fire|soul_fire|cactus)$/.test(side.name)) return 100;
    }
    return 0;
  });
  return result;
}

/** Один владелец управления, статические цели и ограниченное восстановление без вечного setGoal. */
class Navigator {
  constructor({ getBot, config = {}, logger, protectedBlock = null }) {
    this.getBot = getBot;
    this.config = config;
    this.logger = logger;
    this.protectedBlock = protectedBlock;
    this.active = null;
    this.lastRoute = null;
  }

  cancel(reason = 'движение остановлено') {
    if (this.active) { this.active.superseded = true; this.active.reason = reason; }
    const bot = this.getBot();
    if (bot && bot.pathfinder) { bot.pathfinder.setGoal(null); if (bot.clearControlStates) bot.clearControlStates(); }
  }

  async travel(goal, timeoutMs, token, label = 'путь', options = {}) {
    const bot = this.getBot();
    if (!bot || !bot.entity || !bot.pathfinder) return { ok: false, reason: 'disconnected', restarts: 0 };
    if (token) token.throwIfCancelled();
    const finder = bot.pathfinder;
    const settings = this.config.navigation || {};
    const started = Date.now();
    const deadline = started + Math.max(1, timeoutMs);
    const rootMovements = this.active ? this.active.rootMovements : finder.movements;
    if (this.active) this.active.superseded = true;
    const route = { goal, rootMovements, superseded: false };
    this.active = route;
    const movements = profileMovements(rootMovements, bot, { ...options, protectedBlock: this.protectedBlock });
    const sticky = new Map();
    movements.exclusionAreasStep.push((b) => b && b.position ? (sticky.get(spatial.key(b.position)) || 0) : 0);
    let latest = null;
    let noPathAt = null;
    let anchor = bot.entity.position.clone();
    let lastProgress = Date.now();
    let lastCorrection = 0;
    let needsCorrection = false;
    let doorOpened = false;
    let goalCellSince = null;
    let restarts = 0;
    const stuckMs = Math.max(400, Number(settings.stuckMs) || 4500);
    const maxReplans = Math.max(0, Number.isFinite(settings.maxReplans) ? settings.maxReplans : 2);
    const onPath = (result) => {
      if (this.active !== route) return;
      normalizeDoorPath(bot, result.path);
      latest = result;
      if (['noPath', 'timeout'].includes(result.status) && (!result.path || result.path.length === 0)) noPathAt = noPathAt || Date.now();
      else noPathAt = null;
    };
    const onCorrection = () => {
      if (this.active === route && Date.now() - lastCorrection > 750) needsCorrection = true;
    };
    const onDoor = (oldBlock, block) => {
      if (this.active !== route || !woodenDoor(block) || !oldBlock || !block.position) return;
      const before = oldBlock.getProperties ? oldBlock.getProperties() : {};
      const after = block.getProperties ? block.getProperties() : {};
      if (before.open || !after.open || !latest || !latest.path) return;
      if (latest.path.some((p) => Math.abs(p.x - block.position.x) <= 1 && Math.abs(p.z - block.position.z) <= 1 &&
        Math.abs(p.y - block.position.y) <= 2)) doorOpened = true;
    };
    const onEnd = () => { route.disconnected = true; };
    bot.on('path_update', onPath);
    bot.on('forcedMove', onCorrection);
    bot.on('blockUpdate', onDoor);
    bot.on('end', onEnd);
    const offCancel = token ? token.onCancel(() => {
      if (this.active === route) { finder.setGoal(null); bot.clearControlStates(); }
    }) : null;
    const finish = (ok, reason) => {
      const result = { ok, reason, restarts, ms: Date.now() - started,
        visitedNodes: latest ? latest.visitedNodes || 0 : 0 };
      this.lastRoute = { label, ...result };
      if (!ok) this.logger.debug('%s: %s, перестроений %d, %d мс', label, reason, restarts, result.ms);
      return result;
    };
    try {
      finder.setGoal(null);
      finder.setMovements(movements);
      const dynamic = options.dynamic === true || goal instanceof goals.GoalFollow;
      finder.setGoal(goal, dynamic);
      while (Date.now() < deadline) {
        if (token) token.throwIfCancelled();
        if (route.superseded) throw new CancelledError('движение передано новой задаче');
        if (route.disconnected || !bot.entity) return finish(false, 'disconnected');
        const pos = bot.entity.position;
        if (goal.isValid && !goal.isValid()) return finish(false, 'invalid_goal');
        const atGoal = goal.isEnd(pos.floored());
        const validated = options.validate ? options.validate() : true;
        // A* считает достигнутой всю клетку, но её край может быть вне радиуса
        // клика. Не стоим там 3×stuckMs: вызывающий выберет другую рабочую точку.
        if (atGoal && validated) return finish(true, 'arrived');
        if (options.workGoal && validated) return finish(true, 'in_reach');
        if (atGoal && !validated) {
          goalCellSince = goalCellSince || Date.now();
          const centering = options.workGoal && finder.goal && finder.isMoving && finder.isMoving();
          // В клетку бот входит раньше, чем доходит до её центра. Даём
          // движущемуся маршруту закончить этот шаг, но не ждём stuckMs.
          if (!centering || Date.now() - goalCellSince >= 450) return finish(false, 'bad_stance');
        } else goalCellSince = null;
        if (noPathAt && Date.now() - noPathAt >= (Number(settings.noPathGraceMs) || 350)) return finish(false, latest.status === 'timeout' ? 'search_budget' : 'no_path');
        const moved = Math.hypot(pos.x - anchor.x, pos.z - anchor.z) > 0.45 ||
          (bot.entity.onGround && Math.abs(pos.y - anchor.y) > 0.75);
        if (moved) { anchor = pos.clone(); lastProgress = Date.now(); }
        if (doorOpened) {
          doorOpened = false;
          // Upstream postProcessPath останавливается на useOne: следующие
          // узлы остаются углами клеток, и бот упирается в косяк. После
          // подтверждения открытия пересчитываем уже обычную проходную дверь.
          finder.setGoal(goal, dynamic);
          lastProgress = Date.now();
        }
        if (needsCorrection) {
          needsCorrection = false;
          lastCorrection = Date.now();
          // Никаких отложенных setGoal: отменённая цель не «воскреснет» через таймер.
          if (token) token.throwIfCancelled();
          finder.setGoal(goal, dynamic);
          lastProgress = Date.now();
        }
        const busy = (finder.isMining && finder.isMining()) || (finder.isBuilding && finder.isBuilding());
        const idleBudget = busy ? Math.max(stuckMs, 10000) : stuckMs;
        if (Date.now() - lastProgress > idleBudget) {
          if (restarts >= maxReplans) return finish(false, 'stuck');
          restarts += 1;
          // Меняем стоимость проблемного участка, а не запускаем тот же путь снова.
          const next = latest && latest.path && latest.path.find((p) => Math.hypot(p.x - pos.x, p.z - pos.z) > 0.6);
          if (next) sticky.set(spatial.key(next), 30 * restarts);
          finder.setGoal(null);
          bot.clearControlStates();
          finder.setMovements(movements);
          finder.setGoal(goal, dynamic);
          lastProgress = Date.now();
          anchor = pos.clone();
        }
        await sleep(100);
      }
      return finish(false, 'timeout');
    } finally {
      bot.removeListener('path_update', onPath);
      bot.removeListener('forcedMove', onCorrection);
      bot.removeListener('blockUpdate', onDoor);
      bot.removeListener('end', onEnd);
      if (offCancel) offCancel();
      if (this.active === route) {
        finder.setGoal(null);
        bot.clearControlStates();
        finder.setMovements(rootMovements);
        this.active = null;
      }
    }
  }
}

module.exports = { Navigator, SafeMovements, profileMovements, woodenDoor, normalizeDoorPath };
