'use strict';

const { withTimeout, errorMessage, formatDuration } = require('./utils');
const { goals } = require('mineflayer-pathfinder');

// Всё, что жжёт.
const HOT_BLOCKS = /^(lava|fire|soul_fire|magma_block|campfire|soul_campfire)$/;

/** Survival — автопоедание, отступление, защита, защита от зависаний. */
class Survival {
  constructor({ mc, world, actions, tasks, memory, config, logger, say }) {
    this.mc = mc;
    this.world = world;
    this.actions = actions;
    this.tasks = tasks;
    this.memory = memory;
    this.config = config;
    this.logger = logger;
    this.say = say;
    this.timer = null;
    this.ticking = false;
    this.lastEat = 0;
    this.lastFlee = 0;
    this.lastHazard = 0;
    this.lastLowHp = 0;
    this.lastFight = 0;
    this.lastHunt = 0;
    this.lastMessage = 0;
    this._lastPos = null;
    this._lastMoveAt = 0;
  }

  start() {
    if (this.timer) return;
    const period = Math.max(1000, this.config.survival.tickMs);
    this.timer = setInterval(() => {
      this.tick().catch((error) => this.logger.error('Survival: %s', error.stack || error.message));
    }, period);
    if (this.timer.unref) this.timer.unref();
    this.logger.info('Выживание запущено (тик %s мс)', period);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  _notify(text, cooldownMs = 45000) {
    const now = Date.now();
    if (now - this.lastMessage < cooldownMs) return;
    this.lastMessage = now;
    try {
      this.say(text);
    } catch (_) {
      /* ignore */
    }
  }

  _busy() {
    return this.actions.mutex.locked;
  }

  /**
   * Срочное спасение (лава, огонь, мало здоровья). Здесь нельзя отказываться
   * «задача занята»: пока ждём освобождения — можно умереть. Ждём чуть-чуть,
   * дальше действуем в обход.
   */
  async _guardedUrgent(label, fn, timeoutMs = 30000, waitMs = 6000) {
    const until = Date.now() + waitMs;
    while (this._busy() && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    if (this._busy()) this.logger.warn('Срочно (%s): обгоняю занятую задачу', label);
    try {
      return await withTimeout(Promise.resolve().then(fn), timeoutMs, label);
    } catch (error) {
      this.logger.debug('%s: %s', label, errorMessage(error));
      return null;
    }
  }

  async _guarded(label, fn, timeoutMs = 30000) {
    if (this._busy()) return null;
    try {
      return await withTimeout(Promise.resolve().then(fn), timeoutMs, label);
    } catch (error) {
      this.logger.debug('%s: %s', label, errorMessage(error));
      return null;
    }
  }

  async tick() {
    if (this.ticking) return;
    if (!this.mc.ready) return;
    const bot = this.mc.bot;
    if (!bot || !bot.isAlive || !bot.entity) return;

    this.ticking = true;
    try {
      await this._handleHazard(bot);
      await this._handleDanger(bot);
      await this._handleLowHealth(bot);
      await this._handleHunger(bot);
      await this._handleEnvironment(bot);
      this._watchStuck(bot);
    } finally {
      this.ticking = false;
    }
  }

  async _handleDanger(bot) {
    const now = Date.now();
    const hostiles = this.world.hostiles(10);
    if (hostiles.length === 0) return;
    const critical = bot.health <= this.config.survival.criticalHealth;

    const activeGoal = this.tasks.active ? this.tasks.active.goalId : null;
    if (activeGoal === 'heal' && bot.health > 4) {
      // Задача уже отходит и ест — не отбираем у неё управление.
      return;
    }
    if (critical && now - this.lastFlee > 12000) {
      this.lastFlee = now;
      this.logger.warn('Мало здоровья (%s) и враги рядом — отступаю', Math.round(bot.health * 10) / 10);
      this._notify('Мне больно! Отступаю 🏃', 30000);
      this.tasks.cancelActive('критическое здоровье — отступаю', { retry: true });
      await this.actions.stop('отступаю от угрозы');
      // Дать отменённой задаче выпустить pathfinder, иначе наш побег тут же снесут.
      await new Promise((resolve) => setTimeout(resolve, 400));
      const fled = await this._guardedUrgent('побег', () => this._flee(bot, hostiles[0].entity), 20000);
      if (!fled) {
        this.logger.warn('Отступить не вышло — пробую отбиться');
        await this._guardedUrgent('бой', () => this.actions.attack({}), 45000);
      }
      return;
    }

    // Свободен — защищаюсь от близких мобов
    const nearest = hostiles[0];
    const healthyEnough = bot.health >= this.config.survival.criticalHealth + 4;
    if (!this.tasks.active && healthyEnough && nearest.distance <= 6 && now - this.lastFight > 20000) {
      this.lastFight = now;
      this.logger.info('Защищаюсь от %s', nearest.name);
      await this._guarded('защита', () => this.actions.attack({}), 45000);
    }
  }

  async _flee(bot, hostile) {
    if (!hostile || !hostile.position) return false;
    const myPos = bot.entity.position;
    const away = myPos.minus(hostile.position);
    away.y = 0;
    if (away.x * away.x + away.z * away.z < 0.01) {
      away.x = Math.random() - 0.5;
      away.z = Math.random() - 0.5;
    }
    const direction = away.normalize().scale(this.config.survival.fleeDistance);
    const target = myPos.plus(direction);
    // При смерти на пороге некогда ждать pathfinder: живой игрок просто бежит.
    if (bot.health <= 8) {
      const ran = await this._sprintAway(bot, hostile);
      if (ran) return true;
    }
    const goal = new goals.GoalNear(Math.floor(target.x), Math.floor(myPos.y), Math.floor(target.z), 2);
    // Отменённая задача может ещё секунду дёргать pathfinder («The goal was
    // changed»), поэтому пробуем несколько раз, а в конце просто убегаем ногами.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        try { bot.pathfinder.setGoal(null); } catch (_) { /* не в игре */ }
        await withTimeout(bot.pathfinder.goto(goal), 15000, 'отступление');
        return bot.entity.position.distanceTo(hostile.position) > 8;
      } catch (error) {
        const message = errorMessage(error);
        this.logger.warn('Побег (попытка %d) не удался: %s', attempt, message);
        if (/another goal|goal was changed/i.test(message) && attempt < 3) {
          await new Promise((resolve) => setTimeout(resolve, 400));
          continue;
        }
        break;
      }
    }
    return this._sprintAway(bot, hostile);
  }

  /** Крайний случай: бежать от врага на своих двоих, без pathfinder. */
  async _sprintAway(bot, hostile) {
    if (!bot.entity || !hostile || !hostile.position) return false;
    const me = bot.entity.position;
    const dx = me.x - hostile.position.x;
    const dz = me.z - hostile.position.z;
    const len = Math.hypot(dx, dz) || 1;
    try {
      await bot.lookAt(me.offset((dx / len) * 6, 1.5, (dz / len) * 6), true);
      bot.setControlState('forward', true);
      bot.setControlState('sprint', true);
      bot.setControlState('jump', true);
      for (let i = 0; i < 24; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        if (bot.entity.position.distanceTo(hostile.position) > 14) break;
      }
    } catch (error) {
      this.logger.debug('Бегом не вышло: %s', errorMessage(error));
    } finally {
      try {
        bot.setControlState('forward', false);
        bot.setControlState('sprint', false);
        bot.setControlState('jump', false);
      } catch (_) {
        /* уже не в игре */
      }
    }
    const done = bot.entity.position.distanceTo(hostile.position) > 12;
    this.logger.info(done ? 'Убежал на своих двоих' : 'Убежать не вышло — придётся драться');
    return done;
  }

  async _handleHunger(bot) {
    const now = Date.now();
    const cfg = this.config.survival;
    const hasFood = this.world.foods().length > 0;
    if (bot.food <= cfg.eatAtFood && hasFood && now - this.lastEat > 6000) {
      this.lastEat = now;
      const result = await this._guarded('поесть', () => this.actions.eatFood(), 30000);
      if (result && result.ok) this.logger.debug('Поел, еда %s', result.food);
      return;
    }
    if (bot.food <= 6 && !hasFood) {
      if (this.tasks.active) return; // не мешаем задаче игрока
      if (now - this.lastHunt < 60000) return;
      this.lastHunt = now;
      const animals = this.world.animals(40);
      if (animals.length > 0) {
        this.logger.info('Голод (%s) и нет еды — охочусь', bot.food);
        this._notify('Есть хочу, пойду поохочусь 🥩', 60000);
        await this._guarded('охота на еду', () => this.actions.hunt({ count: 1 }), 90000);
      }
    }
  }

  /**
   * Лава и огонь рядом: живой игрок не стоит в горячем. Отходим, а копать вниз
   * в этом месте временно запрещаем — иначе бот лезет в ту же лаву по кругу.
   */
  async _handleHazard(bot) {
    const now = Date.now();
    if (!bot.entity) return;
    const feet = bot.entity.position.floored();
    const hot = [];
    for (let dx = -2; dx <= 2; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dz = -2; dz <= 2; dz += 1) {
          const block = bot.blockAt(feet.offset(dx, dy, dz));
          if (block && HOT_BLOCKS.test(block.name)) hot.push(block);
        }
      }
    }
    if (hot.length === 0) return;
    if (now - this.lastHazard < 5000) return;
    this.lastHazard = now;
    const lava = hot.some((b) => b.name === 'lava');
    this.logger.warn('Рядом %s (%s блоков) — отхожу', lava ? 'лава' : 'огонь', hot.length);
    this._notify(lava ? 'Тут лава! Отхожу 🔥' : 'Горячо! Отхожу 🔥', 20000);
    if (this.tasks.active) this.tasks.cancelActive('рядом лава/огонь', { retry: true });
    if (this.actions.setDigDownBan) this.actions.setDigDownBan(45000);
    await this.actions.stop('отхожу от огня');
    const away = this._awayPoint(bot, hot[0].position, 10);
    await this._guardedUrgent('от лавы', () => withTimeout(
      bot.pathfinder.goto(new goals.GoalNear(away.x, away.y, away.z, 2)),
      12000,
      'от лавы',
    ), 15000);
  }

  /** Точка в стороне от опасного блока. */
  _awayPoint(bot, position, distance) {
    const me = bot.entity.position;
    let dx = me.x - position.x;
    let dz = me.z - position.z;
    const len = Math.hypot(dx, dz);
    if (len < 0.5) {
      dx = Math.random() - 0.5;
      dz = Math.random() - 0.5;
    }
    const norm = Math.hypot(dx, dz) || 1;
    return {
      x: Math.floor(me.x + (dx / norm) * distance),
      y: Math.floor(me.y),
      z: Math.floor(me.z + (dz / norm) * distance),
    };
  }

  /**
   * Мало здоровья, а врагов нет (лава, падение, удушье): поесть, а если совсем
   * плохо — бросить дела и вернуться на базу от греха подальше.
   */
  async _handleLowHealth(bot) {
    const now = Date.now();
    if (bot.health > 10 || now - this.lastLowHp < 20000) return;
    // Если задача уже лечится/пережидает ночь — не мешаем ей.
    const active = this.tasks.active;
    if (active && ['heal', 'food', 'night'].includes(active.goalId)) return;
    this.lastLowHp = now;
    this.logger.warn('Здоровье %s — бросаю дела и лечусь', Math.round(bot.health * 10) / 10);
    this._notify('Мне плохо, зализываю раны 💔', 20000);
    if (this.tasks.active) this.tasks.cancelActive('мало здоровья', { retry: true });
    await this._guardedUrgent('еда', () => this.actions.eatFood(), 14000, 4000);
    const base = this.memory.getBase ? this.memory.getBase() : null;
    if (base && Number.isFinite(base.x)) {
      await this._guardedUrgent('домой', () => withTimeout(
        bot.pathfinder.goto(new goals.GoalNear(base.x, base.y, base.z, 2)),
        25000,
        'домой',
      ), 30000);
    }
  }

  async _handleEnvironment(bot) {
    // огонь/лава
    if (bot.entity.onFire) {
      this.logger.warn('Горю! Ищу выход');
      const water = this.world.findBlocks(['water'], { radius: 12, count: 1 });
      if (water.length > 0) {
        await this._guarded('к воде', () =>
          withTimeout(bot.pathfinder.goto(new goals.GoalBlock(water[0].position.x, water[0].position.y, water[0].position.z)), 12000, 'к воде'),
        15000);
      } else {
        await this._guarded('отойти от огня', () => this._flee(bot, { position: bot.entity.position }), 12000);
      }
      return;
    }
    // тонем
    if (bot.entity.isInWater && bot.oxygenLevel < 5) {
      bot.setControlState('jump', true);
      await new Promise((resolve) => setTimeout(resolve, 1200));
      bot.setControlState('jump', false);
    }
  }

  _watchStuck(bot) {
    const now = Date.now();
    const active = this.tasks.active;
    if (!active) {
      this._lastPos = bot.entity.position.clone();
      this._lastMoveAt = now;
      return;
    }
    const moved = !this._lastPos || bot.entity.position.distanceTo(this._lastPos) > 0.6;
    if (moved) {
      this._lastPos = bot.entity.position.clone();
      this._lastMoveAt = now;
      return;
    }
    const lastActivity = Math.max(this._lastMoveAt || 0, active.lastStepAt() || 0);
    const limit = this.config.survival.stuckTimeoutMs;
    if (now - lastActivity > limit) {
      this.logger.warn('Задача %s зависла без движения (%s) — отменяю и перепланирую', active.id, formatDuration(now - lastActivity));
      this._notify('Я будто застрял, перезапускаю задачу 🔄', 60000);
      this.tasks.cancelActive('застрял', { retry: true });
      this.actions.stop('застрял').catch(() => {});
      this._lastMoveAt = now;
      this._lastPos = bot.entity.position.clone();
    }
  }
}

module.exports = { Survival };
