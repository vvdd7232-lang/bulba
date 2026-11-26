'use strict';

const { ruLabel, truncate, errorMessage } = require('./utils');
const { normalizeToolCalls } = require('./llm');
const { buildSystemPrompt, buildIdlePrompt } = require('./prompts');
const { AUTONOMY_SAFE } = require('./tools');
const { Life } = require('./life');

/**
 * Autonomy — свободный режим: когда игрок молчит, Бульба сам выбирает полезное
 * действие (через LLM, а при её недоступности — по приоритетам выживания).
 */
class Autonomy {
  constructor({ mc, llm, tools, world, actions, tasks, memory, config, logger, say }) {
    this.mc = mc;
    this.llm = llm;
    this.tools = tools;
    this.world = world;
    this.actions = actions;
    this.tasks = tasks;
    this.memory = memory;
    this.config = config;
    this.logger = logger;
    this.say = say;
    this.timer = null;
    this.nextAt = 0;
    this.lastReport = 0;
    this.running = false;
    this.cooldownUntil = 0;
    // Память о неудачах: одно и то же действие не повторяем бесконечно
    // (в мире без деревьев «get_item oak_log» падал каждую минуту подряд).
    this.failures = new Map();
    this.avoidUntil = new Map();
    // «Живой игрок»: свои цели вместо одиночных действий (src/life.js).
    this.life = config.life && config.life.enabled
      ? new Life({ mc, world, actions, memory, config, logger, say })
      : null;
    this.lifeRuns = 0;
    this.lastLifeReport = 0;
  }

  _key(action) {
    return `${action.name}:${JSON.stringify(action.args || {})}`;
  }

  _isAvoided(action) {
    const key = this._key(action);
    const until = this.avoidUntil.get(key);
    if (!until) return false;
    if (Date.now() > until) {
      this.avoidUntil.delete(key);
      this.failures.delete(key);
      return false;
    }
    return true;
  }

  _noteFailure(action) {
    const key = this._key(action);
    const count = (this.failures.get(key) || 0) + 1;
    this.failures.set(key, count);
    if (count >= 2) {
      this.avoidUntil.set(key, Date.now() + 5 * 60 * 1000);
      this.logger.info('Автономность: «%s» не выходит, откладываю на 5 минут', action.name);
    }
  }

  _noteSuccess(action) {
    const key = this._key(action);
    this.failures.delete(key);
    this.avoidUntil.delete(key);
  }

  /** Чем заняться, если привычное действие не получается. */
  _alternativeAction(failed) {
    if (failed && failed.name === 'hunt') return { name: 'explore', args: { distance: 48 } };
    if (failed && failed.name === 'explore') return null;
    if (this.world.animals(48).length > 0) return { name: 'hunt', args: { count: 1 } };
    return { name: 'explore', args: { distance: 48 } };
  }

  start() {
    if (this.timer) return;
    if (!this.config.autonomy.enabled) {
      this.logger.info('Свободный режим выключен (autonomy.enabled=false)');
      return;
    }
    this.nextAt = Date.now() + this.config.autonomy.startDelayMs;
    // В режиме «живого игрока» проверяем чаще: как только цель сделана,
    // бот берётся за следующую, а не ждёт минуту.
    const interval = this.life ? 5000 : Math.max(10000, Math.min(this.config.autonomy.idleIntervalMs, 30000));
    this.timer = setInterval(() => {
      this.tick().catch((error) => this.logger.error('Autonomy: %s', error.stack || error.message));
    }, interval);
    if (this.timer.unref) this.timer.unref();
    this.logger.info(
      this.life
        ? 'Живой режим включён: свои цели, пауза между делами %s мс'
        : 'Свободный режим включён (интервал %s мс)',
      this.life ? this.config.life.pauseMs : this.config.autonomy.idleIntervalMs,
    );
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick() {
    if (!this.config.autonomy.enabled) return;
    if (this.running) return;
    if (!this.mc.ready) return;
    if (this.tasks.active || this.tasks.queue.length > 0) return;
    if (Date.now() < this.nextAt || Date.now() < this.cooldownUntil) return;

    this.running = true;
    const pause = this.life ? this.config.life.pauseMs : this.config.autonomy.idleIntervalMs;
    this.nextAt = Date.now() + pause + Math.floor(Math.random() * 4000);
    try {
      this.tasks.submitAutonomy({
        title: this.life ? 'свои дела' : 'свободный режим',
        run: (task) => this.runTask(task),
        timeoutMs: this.life ? this.config.life.maxGoalMs : undefined,
      });
    } finally {
      this.running = false;
    }
  }

  async runTask(task) {
    const token = task.token;
    const owner = this.memory.getOwner();
    let action = null;
    let result = null;

    // Режим «живой игрок»: сам выбирает цель и доводит её до конца.
    if (this.life) {
      const outcome = await this.life.step({ llm: this.llm, token, task });
      this.lifeRuns += 1;
      this._noteLifeResult(outcome);
      const phrase = outcome.ok ? outcome.summary : null;
      if (phrase) {
        this.memory.addHistory('bot', 'Бульба', phrase);
        this._reportLife(outcome, owner);
      } else {
        this.logger.info('Жизнь: %s', outcome.summary);
        // Не получилось — не долбимся сразу, но и не замираем на минуту.
        this.cooldownUntil = Date.now() + 20000;
      }
      this.nextAt = Date.now() + this.config.life.pauseMs;
      return { reply: phrase || null, goal: outcome.goal };
    }

    if (this.config.autonomy.useLLM) {
      try {
        const ready = this.llm.available || (await this.llm.ensure(60000));
        if (ready) {
          const response = await this.llm.chat({
            messages: [
              {
                role: 'system',
                content: buildSystemPrompt({
                  memory: this.memory,
                  cheatSheet: this.tools.cheatSheet({ autonomy: true }),
                  toolTable: this.tools.toolTable({ autonomy: true }),
                  autonomy: true,
                }),
              },
              {
                role: 'user',
                content: buildIdlePrompt({
                  state: this.world.compact(),
                  cheatSheet: this.tools.cheatSheet({ autonomy: true }),
                  owner: owner ? owner.name : null,
                }),
              },
            ],
            tools: this.tools.ollamaTools({ autonomy: true }),
            temperature: 0.5,
            numPredict: 200,
            label: 'автономность',
          });
          token.throwIfCancelled();
          const calls = normalizeToolCalls(response).filter((c) => AUTONOMY_SAFE.has(c.name));
          if (calls.length > 0) action = calls[0];
        }
      } catch (error) {
        this.logger.warn('Автономность: LLM не помогла (%s), беру решение сам', errorMessage(error));
      }
    }

    if (!action) action = this._heuristicAction();
    if (action && this._isAvoided(action)) {
      const replacement = this._alternativeAction(action);
      if (replacement) {
        this.logger.info('Автономность: «%s» недавно не удалось — вместо него %s', action.name, replacement.name);
        action = replacement;
      }
    }
    if (!action) {
      this.logger.debug('Автономность: нет подходящего действия');
      return { reply: 'Свободный режим: действий не нашёл' };
    }

    this.logger.info('Автономное действие: %s %s', action.name, truncate(JSON.stringify(action.args), 160));
    task.step(`авто: ${action.name}(${truncate(JSON.stringify(action.args), 100)})`);
    result = await this.tools.execute(action.name, action.args, {
      token,
      player: owner ? owner.name : 'мир',
      task,
      actions: this.actions,
      say: (text) => this.say(text),
    });

    if (result && result.ok === false) {
      this._noteFailure(action);
      this.cooldownUntil = Date.now() + 60000;
      this.logger.info('Автономное действие не удалось: %s', result.error);
      return { reply: null };
    }
    this._noteSuccess(action);

    const phrase = this._describe(action, result);
    if (phrase) {
      this.memory.addHistory('bot', 'Бульба', phrase);
      this._reportToOwner(phrase);
    }
    return { reply: phrase };
  }

  /**
   * Живой игрок рассказывает о делах сам — но не каждую минуту и только если
   * владелец рядом. Иначе молчит и просто живёт.
   */
  _reportLife(outcome, owner) {
    if (!outcome || !outcome.ok) return;
    if (!this.config.life.chatReports) return;
    if (!owner) return;
    const near = this.world.playersNear(48).some((p) => p.name.toLowerCase() === owner.name.toLowerCase());
    if (!near) return;
    const now = Date.now();
    // Строительство и находки — новость; обычную «добычу» не комментируем чаще 2 минут.
    const important = /дом|домик|постро|нашёл|наплавил|сделал/i.test(outcome.summary || '');
    const gap = important ? 30000 : 120000;
    if (now - this.lastLifeReport < gap) return;
    this.lastLifeReport = now;
    try {
      this.say(sanitizeChatSafe(outcome.summary));
    } catch (_) {
      /* чат не критичен */
    }
  }

  /** Две неудачи цели подряд — не повторяем её ещё 5 минут (логика внутри Life). */
  _noteLifeResult(outcome) {
    if (!outcome) return;
    if (!outcome.ok) {
      this.logger.debug('Жизнь: цель %s не вышла — %s', outcome.goal, outcome.summary);
    }
  }

  _reportToOwner(text) {
    if (!this.config.autonomy.chatReports) return;
    const owner = this.memory.getOwner();
    if (!owner) return;
    const near = this.world.playersNear(48).some((p) => p.name.toLowerCase() === owner.name.toLowerCase());
    const now = Date.now();
    if (!near || now - this.lastReport < 120000) return;
    this.lastReport = now;
    try {
      this.say(sanitizeChatSafe(text));
    } catch (_) {
      /* ignore */
    }
  }

  _describe(action, result) {
    if (!result) return null;
    switch (action.name) {
      case 'get_item': {
        const label = ruLabel(result.item || action.args.item);
        const have = result.have || result.count || 1;
        // attempts === 0 — предмет уже был в инвентаре, «добыл» тут было бы враньём.
        if (result.attempts === 0) return `У меня уже есть ${label} ×${have} 🥔`;
        return `Сам себе раздобыл: ${label} ×${have} 🥔`;
      }
      case 'mine_block':
        return `Накопал ${ruLabel(result.block || action.args.block)} ×${result.mined || 0}`;
      case 'explore':
        return `Сходил на разведку, прошёл ${result.travelled || 0} блоков`;
      case 'hunt':
        return 'Поохотился, теперь есть еда 🍖';
      case 'eat_food':
        return 'Подкрепился, когда никто не видел';
      case 'attack':
        return result.defeated ? `Отогнал ${result.defeated}` : null;
      case 'remember':
        return result.note || 'Запомнил важное местечко';
      case 'go_to':
        return result.following ? null : 'Вернулся к базе';
      case 'say':
        return null;
      default:
        return null;
    }
  }

  /** Простое поведение без LLM — приоритеты выживания и развития. */
  _heuristicAction() {
    if (!this.mc.ready) return null;
    const bot = this.mc.bot;
    const counts = this.world.inventoryCounts();
    const foodItems = this.world.foods();
    const wood =
      (counts.get('oak_log') || 0) +
      (counts.get('birch_log') || 0) +
      (counts.get('spruce_log') || 0) +
      (counts.get('oak_planks') || 0) +
      (counts.get('birch_planks') || 0) +
      (counts.get('spruce_planks') || 0);
    const tools = this.world.tools().map((t) => t.name);
    const pickaxe = tools.find((t) => t.endsWith('_pickaxe'));
    const sword = tools.find((t) => t.endsWith('_sword'));
    const torch = counts.get('torch') || 0;
    const base = this.memory.getBase();

    if (foodItems.length === 0 && bot.food <= 14) {
      if (this.world.animals(40).length > 0) return { name: 'hunt', args: { count: 1 } };
      return { name: 'explore', args: { distance: 40 } };
    }
    if (bot.food <= this.config.survival.eatAtFood && foodItems.length > 0) {
      return { name: 'eat_food', args: {} };
    }
    if (wood < 8) return { name: 'get_item', args: { item: 'oak_log', count: 8 } };
    if (!pickaxe) return { name: 'get_item', args: { item: 'stone_pickaxe', count: 1 } };
    if (!sword && bot.food > 10) return { name: 'get_item', args: { item: 'stone_sword', count: 1 } };
    if (torch < 8 && (counts.get('coal') || 0) > 0) return { name: 'get_item', args: { item: 'torch', count: 8 } };
    if (!base) return { name: 'remember', args: { key: 'base' } };
    const isNight = this.world.isNight();
    if (isNight) {
      const pos = this.world.position();
      const far = pos && base ? Math.hypot(pos.x - base.x, pos.z - base.z) > 24 : false;
      if (far) return { name: 'go_to', args: { x: base.x, y: base.y, z: base.z } };
      if (this.world.hostiles(16).length > 0) return { name: 'attack', args: {} };
    }
    return { name: 'explore', args: { distance: 32 } };
  }
}

function sanitizeChatSafe(text) {
  return String(text || '')
    .replace(/§[0-9a-fk-or]/gi, '')
    .replace(/\r?\n/g, ' ')
    .slice(0, 200);
}

module.exports = { Autonomy };
