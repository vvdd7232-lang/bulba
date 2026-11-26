'use strict';

/**
 * Life — «жизнь» Бульбы, когда им никто не командует.
 *
 * В отличие от старого свободного режима (одно действие раз в минуту) бот ведёт
 * себя как игрок: ставит себе цель, идёт её делать, доводит до конца и берётся
 * за следующую. Цели те же, что у человека за компьютером: не умереть с голоду,
 * сделать инструменты, набрать дерева, поставить домик, накопать железа,
 * осмотреться.
 *
 * Модель (Ollama) может «подумать» и выбрать цель из списка — но выбор
 * проверяется: чего в списке нет, того не будет. Если модель молчит или
 * недоступна, цели выбираются по правилам. Эти правила — полноценный рабочий
 * режим: на них же держится и выбор модели.
 */

const { ruLabel, truncate, sleep } = require('./utils');
const { parseJsonLoose, errorMessage } = require('./utils');
const { shelterPlan, findBuildSite, pickMaterial } = require('./building');

// Породы дерева, которые могут встретиться: доски и брёвна считаем вместе.
const PLANK_WOODS = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry', 'pale_oak', 'bamboo', 'crimson', 'warped'];
const PLANKS = PLANK_WOODS.map((w) => `${w}_planks`);
const LOGS = PLANK_WOODS.map((w) => (w === 'bamboo' ? 'bamboo_block' : w === 'crimson' || w === 'warped' ? `${w}_stem` : `${w}_log`));

// Качество инструмента: если в сумке и каменная, и железная кирка — берём железную.
const TOOL_RANK = ['netherite', 'diamond', 'iron', 'golden', 'stone', 'wooden', 'copper'];

function bestTool(tools, suffix) {
  const found = tools.filter((name) => name.endsWith(suffix));
  if (found.length === 0) return null;
  const rank = (name) => {
    const i = TOOL_RANK.findIndex((m) => name.startsWith(m));
    return i === -1 ? TOOL_RANK.length : i;
  };
  return found.sort((a, b) => rank(a) - rank(b))[0];
}

function countOf(counts, names) {
  if (!counts) return 0;
  const list = Array.isArray(names) ? names : [names];
  return list.reduce((sum, name) => sum + (counts.get(name) || 0), 0);
}

/**
 * Что видит бот «прямо сейчас» — вход для всех целей.
 */
function readState({ world, memory, config }) {
  const counts = world.inventoryCounts ? world.inventoryCounts() : new Map();
  const tools = (world.tools ? world.tools() : []).map((t) => t.name);
  const foods = world.foods ? world.foods() : [];
  const pos = world.position ? world.position() : null;
  const bot = world.bot || null;
  const health = bot && Number.isFinite(bot.health) ? bot.health : 20;
  const food = bot && Number.isFinite(bot.food) ? bot.food : 20;
  const shelter = memory.getFact ? memory.getFact('shelter') : null;
  return {
    counts,
    tools,
    foods,
    pos,
    health,
    food,
    wood: countOf(counts, LOGS) + countOf(counts, PLANKS),
    logs: countOf(counts, LOGS),
    planks: countOf(counts, PLANKS),
    cobble: countOf(counts, ['cobblestone']),
    torches: countOf(counts, ['torch']),
    coal: countOf(counts, ['coal', 'charcoal']),
    pickaxe: bestTool(tools, '_pickaxe'),
    sword: bestTool(tools, '_sword'),
    axe: bestTool(tools, '_axe'),
    isNight: world.isNight ? world.isNight() : false,
    hostiles: world.hostiles ? world.hostiles(16) : [],
    animals: world.animals ? world.animals(40) : [],
    base: memory.getBase ? memory.getBase() : null,
    shelter: shelter ? shelter.value || shelter : null,
    dimension: bot && bot.game ? bot.game.dimension : 'minecraft:overworld',
    config,
  };
}

/** Насколько у бота «всё хорошо»: кирка/меч/дерево/еда. */
function gearScore(state) {
  let score = 0;
  if (state.pickaxe) score += state.pickaxe.startsWith('wooden') ? 1 : state.pickaxe.startsWith('stone') ? 2 : 3;
  if (state.sword) score += 1;
  if (state.wood >= 16) score += 1;
  if (state.foods.length > 0) score += 1;
  if (state.shelter) score += 2;
  return score;
}

/**
 * Цели. weight — приоритет (больше = важнее). available(state) — стоит ли
 * браться сейчас. run(life, state, token) — что делать.
 */
// Цели, которые можно брать при малом здоровье. Всё остальное подождёт:
// сначала выжить, потом кирки и дома.
const SAFE_AT_LOW_HP = new Set(['heal', 'food', 'night']);

// «Прогулки» и «переждать ночь» не про ресурсы: их не откладываем за отсутствие
// прогресса в инвентаре, иначе бот просто встанет.
const NOT_PRODUCTIVE = new Set(['explore', 'night']);

function buildGoals() {
  return [
    {
      id: 'heal',
      weight: 102,
      title: 'зализать раны',
      reason: 'здоровья мало — сначала выжить',
      available: (s) => s.health <= 10,
      async run(life, s, token) {
        // Отойти от врагов: живой игрок не стоит на месте под ударами.
        if (s.hostiles.length > 0 && s.pos) {
          const enemy = s.hostiles[0].entity.position;
          const dx = s.pos.x - enemy.x;
          const dz = s.pos.z - enemy.z;
          const len = Math.hypot(dx, dz) || 1;
          const target = {
            x: Math.round(s.pos.x + (dx / len) * 24),
            y: s.pos.y,
            z: Math.round(s.pos.z + (dz / len) * 24),
          };
          try {
            await life.actions.goTo(target, token);
          } catch (error) {
            if (error && error.name === 'CancelledError') throw error;
          }
        }
        // Поесть — здоровье восстанавливается только на сытый желудок.
        try {
          await life.actions.eatFood(token);
        } catch (error) {
          if (error && error.name === 'CancelledError') throw error;
        }
        // Отсидеться, пока не полегчает (но не дольше минуты).
        let now = life.state();
        for (let i = 0; i < 12 && now.health < 14; i += 1) {
          await sleep(3000);
          now = life.state();
          if (now.hostiles.some((h) => h.distance <= 6)) break;
        }
        return {
          ok: true,
          summary: now.health >= 14
            ? `Подлечился: ${Math.round(now.health)}/20`
            : `Отсиделся в стороне, силы ещё не вернулись (${Math.round(now.health)}/20)`,
        };
      },
    },
    {
      id: 'food',
      weight: 100,
      title: 'разжиться едой',
      reason: 'голодно, а еды нет',
      available: (s) => s.foods.length === 0 && s.food <= 16,
      async run(life, s, token) {
        if (s.animals.length > 0) {
          const result = await life.actions.hunt({ count: 2 }, token);
          return { ok: true, summary: `Поохотился: ${describeDrops(result)}` };
        }
        const result = await life.actions.explore({ distance: 48 }, token);
        return { ok: true, summary: `Искал еду, прошёл ${result.travelled || 0} блоков` };
      },
    },
    {
      id: 'night',
      weight: 95,
      title: 'переждать ночь',
      reason: 'ночь, а рядом враги',
      available: (s) =>
        s.isNight &&
        (s.hostiles.some((h) => h.distance <= 14) || (s.base && s.pos && Math.hypot(s.pos.x - s.base.x, s.pos.z - s.base.z) > 20)),
      async run(life, s, token) {
        // Дом важнее прогулок: ночью сначала к базе.
        if (s.base && s.pos && Math.hypot(s.pos.x - s.base.x, s.pos.z - s.base.z) > 4) {
          try {
            // В дом надо зайти, а не встать рядом: radius 0 — ровно в клетку.
            await life.actions.goTo({ x: s.base.x, y: s.base.y, z: s.base.z, distance: 0 }, token);
          } catch (error) {
            if (error && error.name === 'CancelledError') throw error;
          }
        }
        // Внутри дома не убегаем от мобов в темноту: стены как раз для этого.
        const home = s.shelter && s.base ? { x: s.base.x, y: s.base.y, z: s.base.z } : null;
        // Двери нет — на ночь затыкаем проём, утром откроем обратно.
        // Затыкаем только изнутри: иначе запрём себя снаружи, к мобам.
        let plug = null;
        const inside = life.insideHome(life.state());
        if (home && inside && s.hostiles.some((h) => h.distance <= 16)) {
          try {
            plug = await life.plugDoor(s, token);
          } catch (error) {
            if (error && error.name === 'CancelledError') throw error;
          }
        }
        const watch = await life.nightWatch(token, { home });
        // Открываем проём только утром: ночью — сидим за стеной.
        if (plug && !life.state().isNight && life.insideHome(life.state())) {
          try {
            await life.unplugDoor(plug, token);
          } catch (error) {
            if (error && error.name === 'CancelledError') throw error;
          }
        }
        if (watch.fought) return { ok: true, summary: `Отбивался от ${ruLabel(watch.fought)}` };
        if (watch.reason === 'спокойно') return { ok: true, summary: 'Ночь спокойная — можно и делом заняться' };
        if (watch.reason === 'рассвело') return { ok: true, summary: 'Дождался утра на базе' };
        return { ok: true, summary: 'Переждал ночь на базе' };
      },
    },
    {
      id: 'pickaxe',
      weight: 90,
      title: 'сделать кирку',
      reason: 'без кирки ни камень не взять, ни дом не поставить',
      available: (s) => !s.pickaxe,
      async run(life, s, token) {
        const result = await life.actions.obtainItem({ item: 'stone_pickaxe', count: 1 }, token);
        return { ok: true, summary: `Сделал ${ruLabel(result.item || 'stone_pickaxe')} — теперь камень мой` };
      },
    },
    {
      id: 'axe',
      weight: 86,
      title: 'сделать топор',
      reason: 'без топора каждое бревно рублю в четыре раза дольше',
      available: (s) => !s.axe && (s.logs >= 4 || s.planks >= 2),
      async run(life, s, token) {
        const result = await life.actions.obtainItem({ item: 'stone_axe', count: 1 }, token);
        const axe = life.state().axe;
        if (!axe) throw new Error('топор так и не появился');
        return { ok: true, summary: `Топор: ${ruLabel(axe)}` };
      },
    },
    {
      id: 'sword',
      weight: 88,
      title: 'сделать меч',
      reason: 'ночью всякое лезет, нужен меч',
      available: (s) => !s.sword && !!s.pickaxe,
      async run(life, s, token) {
        const result = await life.actions.obtainItem({ item: 'stone_sword', count: 1 }, token);
        return { ok: true, summary: `Сделал ${ruLabel(result.item || 'stone_sword')} — есть чем отбиваться` };
      },
    },
    {
      id: 'wood',
      weight: 80,
      title: 'набрать дерева',
      reason: 'дерева мало, а из него всё остальное',
      available: (s) => s.logs < 16,
      async run(life, s, token) {
        // Порода — та, что рядом и уже в кармане: в берёзовом лесу дуб не ищем.
        const wood = life.actions.detectWood ? life.actions.detectWood(s.counts) : 'oak';
        const item = `${wood}_log`;
        // obtainItem — «чтобы стало N штук», а не «добудь ещё N»: просим 16 всего.
        const result = await life.actions.obtainItem({ item, count: 16 }, token);
        const after = life.state().logs;
        if (after <= s.logs) throw new Error(`дерева больше не стало (было ${s.logs})`);
        return { ok: true, summary: `Дерево: ${ruLabel(result.item || item)} ×${after}` };
      },
    },
    {
      id: 'base',
      weight: 70,
      title: 'обустроить базу',
      reason: 'у меня ещё нет своего места',
      available: (s) => !s.base,
      async run(life) {
        const pos = life.actions.rememberBaseHere();
        return { ok: Boolean(pos), summary: pos ? `Запомнил базу на (${Math.round(pos.x)}, ${Math.round(pos.y)}, ${Math.round(pos.z)})` : null };
      },
    },
    {
      id: 'shelter',
      weight: 68,
      title: 'построить домик',
      reason: 'без крыши над головой ночью неуютно',
      available: (s) => !s.shelter && !!s.base && s.wood >= 12,
      async run(life, s, token) {
        return life.buildShelter(s, token);
      },
    },
    {
      id: 'torch',
      weight: 60,
      title: 'сделать факелы',
      reason: 'свет нужен — и в доме, и в шахте',
      available: (s) => s.torches < 4 && (s.coal > 0 || s.wood >= 4),
      async run(life, s, token) {
        const result = await life.actions.obtainItem({ item: 'torch', count: 8 }, token);
        return { ok: true, summary: `Наготовил факелов: ${result.have || 8}` };
      },
    },
    {
      id: 'iron',
      weight: 55,
      title: 'добыть железо',
      reason: 'пора переходить с камня на железо',
      available: (s) => !!s.pickaxe && !s.pickaxe.startsWith('wooden') && s.pickaxe.indexOf('iron') === -1 && s.pickaxe.indexOf('diamond') === -1 && gearScore(s) >= 5,
      async run(life, s, token) {
        const result = await life.actions.obtainItem({ item: 'iron_ingot', count: 3 }, token);
        return { ok: true, summary: `Наплавил железа: ${result.have || 3} слитка` };
      },
    },
    {
      id: 'upgrade',
      weight: 54,
      title: 'сделать железную кирку',
      reason: 'слитки есть — грех не сделать кирку получше',
      available: (s) => countOf(s.counts, ['iron_ingot']) >= 3 && s.pickaxe && !s.pickaxe.startsWith('iron') && !s.pickaxe.startsWith('diamond'),
      async run(life, s, token) {
        const result = await life.actions.obtainItem({ item: 'iron_pickaxe', count: 1 }, token);
        return { ok: true, summary: `Сделал ${ruLabel(result.item || 'iron_pickaxe')}` };
      },
    },
    {
      id: 'fuel',
      weight: 44,
      title: 'наделать факелов про запас',
      reason: 'свет понадобится и в шахте, и ночью',
      available: (s) => s.torches < 16 && (s.coal > 0 || s.logs >= 4),
      async run(life, s, token) {
        const result = await life.actions.obtainItem({ item: 'torch', count: 16 }, token);
        return { ok: true, summary: `Факелов теперь ${result.have || 16} — хватит надолго` };
      },
    },
    {
      id: 'stock',
      weight: 42,
      title: 'накопать руды про запас',
      reason: 'снаряжение есть — пора делать запасы',
      available: (s) =>
        !!s.pickaxe &&
        /^(iron|diamond|netherite)_/.test(s.pickaxe) &&
        countOf(s.counts, ['iron_ingot']) < 6,
      async run(life, s, token) {
        const before = countOf(s.counts, ['iron_ingot']);
        const result = await life.actions.obtainItem({ item: 'iron_ingot', count: 6 }, token);
        const after = countOf(life.state().counts, ['iron_ingot']);
        if (after <= before) throw new Error('железа больше не стало');
        return { ok: true, summary: `Запас железа: ${after} слитков` };
      },
    },
    {
      id: 'explore',
      weight: 10,
      title: 'осмотреться',
      reason: 'дел неотложных нет — пойду посмотрю, что вокруг',
      available: () => true,
      async run(life, s, token) {
        const result = await life.actions.explore({ distance: 40 }, token);
        const found = result.discovered && Object.keys(result.discovered).length > 0
          ? `, приметил ${Object.keys(result.discovered).slice(0, 3).map((n) => ruLabel(n)).join(', ')}`
          : '';
        return { ok: true, summary: `Сходил на разведку: ${result.travelled || 0} блоков${found}` };
      },
    },
  ];
}

function describeDrops(result) {
  const drops = Array.isArray(result && result.received) ? result.received : [];
  if (drops.length === 0) return 'мясо и шкуры';
  return drops.slice(0, 3).map((d) => `${ruLabel(d.name)}×${d.count}`).join(', ');
}

class Life {
  constructor({ mc, world, actions, memory, config, logger, say }) {
    this.mc = mc;
    this.world = world;
    this.actions = actions;
    this.memory = memory;
    this.config = config;
    this.logger = logger;
    this.say = say;
    this.goals = buildGoals();
    this.lastGoal = null;
    this.history = [];
    this.blockedUntil = new Map();
    this.idleStreak = 0;
    this.idleGoals = new Set();
  }

  get settings() {
    return this.config.life || {};
  }

  state() {
    const state = readState({ world: this.world, memory: this.memory, config: this.config });
    state.bot = this.mc && this.mc.bot ? this.mc.bot : null;
    // Здоровье и еда — всегда из живого бота, а не из снимка мира: иначе
    // «сытый» бот с food=20 полезет в драку голодным.
    if (state.bot) {
      if (Number.isFinite(state.bot.health)) state.health = state.bot.health;
      if (Number.isFinite(state.bot.food)) state.food = state.bot.food;
    }
    return state;
  }

  /**
   * Отпечаток состояния: если после «успешной» цели ничего не изменилось
   * (ни ресурсов, ни снаряжения), значит работа была пустой — не повторяем.
   */
  signature(state = this.state()) {
    return [
      state.pickaxe || '-',
      state.sword || '-',
      state.axe || '-',
      countOf(state.counts, ['raw_iron', 'iron_ingot']),
      state.wood,
      state.cobble,
      state.torches,
      state.foods.reduce((sum, f) => sum + f.count, 0),
      state.shelter ? 1 : 0,
      state.base ? 1 : 0,
    ].join('|');
  }

  /** Цели, которые сейчас имеют смысл, по убыванию важности. */
  candidates(state = this.state()) {
    return this.goals
      .filter((goal) => {
        const until = this.blockedUntil.get(goal.id) || 0;
        if (Date.now() < until) return false;
        // Цель, которая уже ничего не изменила, не повторяем, пока в мире не
        // появилось что-то новое: как игрок, бросивший пустое занятие.
        if (this.idleGoals.has(goal.id) && !NOT_PRODUCTIVE.has(goal.id)) return false;
        // При малом здоровье — только то, что не убьёт.
        if (state.health <= 8 && !SAFE_AT_LOW_HP.has(goal.id)) return false;
        try {
          return goal.available(state);
        } catch (error) {
          this.logger.warn('Цель %s: %s', goal.id, error.message);
          return false;
        }
      })
      .sort((a, b) => b.weight - a.weight);
  }

  /** Выбор по правилам: самая важная доступная цель. */
  choose(state = this.state()) {
    const list = this.candidates(state);
    const goal = list[0] || null;
    return goal ? { goal, source: 'rules', reason: goal.reason } : null;
  }

  /**
   * «Подумать» с моделью: она выбирает одну цель из списка и объясняет.
   * Любой ответ проверяется — выдуманную цель не берём.
   */
  async think(llm, state = this.state()) {
    const list = this.candidates(state);
    if (!llm || !llm.available || list.length === 0) return this.choose(state);
    const options = list.slice(0, 8);
    try {
      const response = await llm.chat({
        messages: [
          {
            role: 'system',
            content:
              'Ты — Бульба, игрок в Minecraft. Тебе надо выбрать, чем заняться прямо сейчас. ' +
              'Ответь ТОЛЬКО JSON вида {"goal":"id","reason":"коротко по-русски, зачем"}. ' +
              'id выбирай строго из списка.',
          },
          {
            role: 'user',
            content: [
              `ЗАНЯТИЯ: ${options.map((g) => `${g.id} — ${g.title}`).join('; ')}`,
              `СОСТОЯНИЕ: ${this.describeState(state)}`,
            ].join('\n'),
          },
        ],
        format: 'json',
        temperature: 0.4,
        numPredict: 120,
        label: 'жизнь',
      });
      const parsed = parseJsonLoose(response.content);
      const wanted = parsed && typeof parsed === 'object' ? String(parsed.goal || '').trim() : '';
      const goal = options.find((g) => g.id === wanted);
      if (!goal) {
        this.logger.debug('Модель выбрала неизвестную цель «%s» — решаю по правилам', truncate(wanted, 30) || '(пусто)');
        return this.choose(state);
      }
      const reason = parsed.reason ? truncate(String(parsed.reason), 120) : goal.reason;
      return { goal, source: 'llm', reason };
    } catch (error) {
      this.logger.debug('Модель не подумала: %s', errorMessage(error));
      return this.choose(state);
    }
  }

  /** Короткое состояние для промпта и логов. */
  describeState(state = this.state()) {
    const bits = [
      `hp ${Math.round(state.health)}/20`,
      `еда ${Math.round(state.food)}/20`,
      `${state.isNight ? 'ночь' : 'день'}`,
      `кирка: ${state.pickaxe ? ruLabel(state.pickaxe) : 'нет'}`,
      `меч: ${state.sword ? ruLabel(state.sword) : 'нет'}`,
      `дерево: ${state.wood}`,
      `еда в кармане: ${state.foods.reduce((sum, f) => sum + f.count, 0)}`,
      `дом: ${state.shelter ? 'есть' : 'нет'}`,
      `врагов рядом: ${state.hostiles.length}`,
    ];
    return bits.join(', ');
  }

  /**
   * Один «заход» жизни: подумать → сделать → сказать, что вышло.
   * Возвращает { goal, source, reason, ok, summary }.
   */
  async step({ llm = null, token = null, task = null } = {}) {
    const state = this.state();
    const decision = await this.think(llm, state);
    if (!decision) return { ok: false, summary: 'Дел не придумал' };
    const goal = decision.goal;
    this.lastGoal = goal.id;
    if (task) {
      task.step(`цель: ${goal.title}`);
      task.goalId = goal.id;
    }
    this.logger.info('Жизнь: цель «%s» (%s) — %s', goal.id, decision.source === 'llm' ? 'выбрала модель' : 'по правилам', decision.reason);
    const startedAt = Date.now();
    const startedSignature = this.signature(state);
    try {
      const result = await goal.run(this, state, token);
      // Цель могла дойти до конца уже после отмены (команда игрока, смерть,
      // стоп) — тогда это не «готово», а отменено.
      if (token && token.cancelled) {
        const err = new Error('отменено');
        err.name = 'CancelledError';
        throw err;
      }
      const summary = (result && result.summary) || `Занялся: ${goal.title}`;
      this.history.push({ at: new Date().toISOString(), goal: goal.id, ok: result ? result.ok !== false : true, summary });
      if (this.history.length > 40) this.history.shift();
      this.blockedUntil.delete(goal.id);
      const changed = this._noteProgress(goal.id, startedSignature, state.pos);
      if (!changed && !NOT_PRODUCTIVE.has(goal.id)) {
        this.logger.info('Жизнь: «%s» не меняет дела — займусь другим', goal.title);
      }
      return { goal: goal.id, title: goal.title, source: decision.source, reason: decision.reason, ok: true, summary, ms: Date.now() - startedAt };
    } catch (error) {
      // Отмену (команда игрока, смерть, стоп) не глотаем: задача должна
      // честно завершиться отменённой, а не «готово» с красивым отчётом.
      if ((error && error.name === 'CancelledError') || (token && token.cancelled)) {
        throw error instanceof Error ? error : new Error(errorMessage(error) || 'отменено');
      }
      const message = errorMessage(error);
      this.logger.warn('Жизнь: цель «%s» не вышла: %s', goal.id, message);
      // Цель, которая два раза подряд не получилась, откладываем — как игрок,
      // который не может найти дерево и идёт заниматься другим.
      const tries = (this.blockedUntil.get(`${goal.id}:tries`) || 0) + 1;
      if (tries >= 2) {
        this.blockedUntil.set(goal.id, Date.now() + 5 * 60 * 1000);
        this.blockedUntil.set(`${goal.id}:tries`, 0);
        this.logger.info('Жизнь: «%s» отложил на 5 минут', goal.title);
      } else {
        this.blockedUntil.set(`${goal.id}:tries`, tries);
      }
      return { goal: goal.id, title: goal.title, source: decision.source, reason: decision.reason, ok: false, summary: `Не вышло: ${truncate(message, 140)}`, ms: Date.now() - startedAt };
    }
  }

  /** Стоит ли бот внутри своего дома (а не просто рядом). */
  insideHome(state) {
    const shelter = state.shelter;
    const pos = state.pos;
    if (!shelter || !shelter.origin || !shelter.size || !pos) return false;
    const o = shelter.origin;
    const size = Number(shelter.size);
    // Внутри — это внутренние клетки, без стен и дверного проёма.
    const inside = pos.x >= o.x + 0.9 && pos.x <= o.x + size - 1.1
      && pos.z >= o.z + 0.9 && pos.z <= o.z + size - 1.1
      && pos.y >= o.y + 0.5 && pos.y <= o.y + 2.6;
    return inside;
  }

  /** Клетка двери: из факта дома или по умолчанию (дверь с юга, посередине). */
  doorCell(state) {
    const shelter = state.shelter;
    if (!shelter || !shelter.origin || !shelter.size) return null;
    if (shelter.door && Number.isFinite(shelter.door.x)) return shelter.door;
    const mid = Math.floor((Number(shelter.size) - 1) / 2);
    return {
      x: Math.floor(shelter.origin.x) + mid,
      y: Math.floor(shelter.origin.y) + 1,
      z: Math.floor(shelter.origin.z) + Number(shelter.size) - 1,
    };
  }

  /**
   * Двери нет — затыкаем проём блоком на ночь. Так делает любой игрок без двери,
   * иначе мобы заходят в дом как к себе.
   */
  async plugDoor(state, token) {
    const cell = this.doorCell(state);
    const bot = this.actions.bot;
    if (!cell || !bot || !bot.entity) return null;
    const { Vec3 } = require('vec3');
    const at = bot.blockAt(new Vec3(cell.x, cell.y, cell.z));
    if (!at) return null;
    if (!/^(air|cave_air|void_air)$/.test(at.name)) return { cell, plugged: false, reason: 'уже закрыто' };
    const material = ['cobblestone', 'dirt', 'oak_planks', 'birch_planks', 'spruce_planks', 'stone']
      .find((name) => (state.counts.get(name) || 0) > 0);
    if (!material) return null;
    this.logger.info('Ночь: затыкаю дверной проём (%s) — чтобы не лезли', ruLabel(material, material));
    try {
      await this.actions.placeBlocks({ block: material, positions: [cell] }, token);
    } catch (error) {
      if (error && error.name === 'CancelledError') throw error;
      this.logger.info('Проём не заткнулся: %s', errorMessage(error));
      return null;
    }
    return { cell, plugged: true };
  }

  /** Утром проём снова открыт: свой же блок убираем. */
  async unplugDoor(plug, token) {
    if (!plug || !plug.plugged || !plug.cell) return;
    const bot = this.actions.bot;
    if (!bot || !bot.entity) return;
    const { Vec3 } = require('vec3');
    const at = bot.blockAt(new Vec3(plug.cell.x, plug.cell.y, plug.cell.z));
    if (!at || /^(air|cave_air|void_air)$/.test(at.name)) return;
    try {
      await bot.dig(at);
      this.logger.info('Утро: открыл проём обратно');
    } catch (error) {
      if (error && error.name === 'CancelledError') throw error;
      this.logger.debug('Проём не открылся: %s', errorMessage(error));
    }
  }

  /**
   * Ночь по-игроцки: не бродить в темноте без оружия, а отсидеться и отбиться,
   * если лезут. Возвращает { done, reason, fought }.
   */
  async nightWatch(token, { maxMs = 90000, home = null } = {}) {
    const started = Date.now();
    let fought = null;
    let retreats = 0;
    while (Date.now() - started < maxMs) {
      if (token) token.throwIfCancelled();
      const state = this.state();
      if (!state.isNight) return { done: true, reason: 'рассвело', fought };
      if (state.health <= 8) return { done: false, reason: 'здоровье', fought };
      const close = state.hostiles.filter((h) => h.distance <= 6);
      if (close.length > 0) {
        // Дома стены — убегать в чистое поле глупо: сидим внутри и бьём тех,
        // кто пролез. Убегаем только если дома нет или мы далеко от него.
        const atHome = home && state.pos
          ? Math.hypot(state.pos.x - home.x, state.pos.z - home.z) <= 5
          : false;
        const canFight = !!state.sword && state.health >= 12;
        const dangerous = close.some((h) => h.distance <= 2.5)
          ? close.length >= 3 && !canFight
          : close.length >= 2 || !state.sword || state.health < 12;
        if (dangerous && !atHome) {
          retreats += 1;
          // Отходим, пока ночь не кончится или враг не отстанет. Сдаваться
          // после четырёх шагов — значит вернуть пустую цель и получить
          // «погулять» посреди ночи.
          if (retreats > 12) return { done: false, reason: 'опасно', fought };
          const target = home && state.pos
            ? { x: Math.floor(home.x), y: Math.floor(home.y), z: Math.floor(home.z) }
            : this.awayPoint(state, close[0].entity.position, 20);
          if (!target) return { done: false, reason: 'опасно', fought };
          this.logger.info(
            home ? 'Ночь: враги рядом — прячусь в дом (%d, %d, %d)' : 'Ночь: враги рядом — отхожу в (%d, %d, %d)',
            target.x,
            target.y,
            target.z,
          );
          try {
            await this.actions.goTo(target, token);
          } catch (error) {
            if (error && error.name === 'CancelledError') throw error;
          }
          await sleep(2000);
          continue;
        }
        try {
          const result = await this.actions.attack({ target: close[0].name }, token);
          if (result && result.defeated) fought = result.defeated;
        } catch (error) {
          if (error && error.name === 'CancelledError') throw error;
          return { done: false, reason: 'опасно', fought };
        }
        continue;
      }
      if (state.hostiles.length === 0) return { done: true, reason: 'спокойно', fought };
      await sleep(3000);
    }
    return { done: false, reason: 'ночь длинная', fought };
  }

  /** Точка в стороне от угрозы: куда отходить. */
  awayPoint(state, threat, distance = 20) {
    const pos = state.pos;
    if (!pos || !threat) return null;
    const dx = pos.x - threat.x;
    const dz = pos.z - threat.z;
    const len = Math.hypot(dx, dz) || 1;
    return {
      x: Math.round(pos.x + (dx / len) * distance),
      y: pos.y,
      z: Math.round(pos.z + (dz / len) * distance),
    };
  }

  /** После дела сравниваем состояние: изменилось — забываем пустые цели. */
  _noteProgress(goalId, before, fromPos = null) {
    let now = null;
    try {
      now = this.state();
    } catch (_) {
      now = null;
    }
    const after = now ? this.signature(now) : null;
    // Ушёл далеко от пустого места — пробуем снова: там может быть и дерево, и руда.
    if (now && fromPos && now.pos) {
      const moved = Math.hypot(now.pos.x - fromPos.x, now.pos.z - fromPos.z);
      if (moved >= 24) {
        if (this.idleGoals.size > 0) this.logger.info('Жизнь: ушёл на %d блоков — пробую цели заново', Math.round(moved));
        this.idleGoals.clear();
        this.idleStreak = 0;
        return true;
      }
    }
    if (!after || after === before) {
      this.idleStreak += 1;
      if (goalId && !NOT_PRODUCTIVE.has(goalId)) this.idleGoals.add(goalId);
      // Список не очищаем по числу неудач: иначе после четвёртой пустой
      // цели начинается тот же круг. Новое место или реальный прогресс
      // снимут запрет, а ночь и разведка доступны и без него.
      return false;
    }
    this.idleStreak = 0;
    this.idleGoals.clear();
    return true;
  }

  /** Стоит ли в этой клетке нужный блок (факелы ставятся как wall_torch). */
  _isPlaced(at, blockName) {
    if (!at || !at.name) return false;
    if (at.name === blockName) return true;
    if (blockName === 'torch') return at.name === 'wall_torch';
    return false;
  }

  /** Какие клетки чертежа уже стоят как надо. */
  builtCells(plan) {
    const { Vec3 } = require('vec3');
    const bot = this.actions.bot;
    const done = new Set();
    if (!bot || !bot.entity) return done;
    for (const phase of plan.phases) {
      for (const pos of phase.positions) {
        let at = null;
        try {
          at = bot.blockAt(new Vec3(pos.x, pos.y, pos.z));
        } catch (_) {
          continue;
        }
        if (this._isPlaced(at, phase.block)) done.add(`${pos.x},${pos.y},${pos.z}`);
      }
    }
    return done;
  }

  /** Чертёж без уже поставленных клеток — чтобы продолжать с того места, где встали. */
  trimPlan(plan, done) {
    const phases = plan.phases
      .map((phase) => ({
        ...phase,
        positions: phase.positions.filter((pos) => !done.has(`${pos.x},${pos.y},${pos.z}`)),
      }))
      .filter((phase) => phase.positions.length > 0);
    return { ...plan, phases };
  }

  /**
   * Строит домик рядом с базой: ищет ровную площадку, делает чертёж,
   * добывает материалы и ставит блок за блоком.
   *
   * Недостроенный дом не бросаем: чертёж и место лежат в памяти
   * (факт `shelter_build`), и в следующий раз бот продолжает с того же угла,
   * а не начинает второй дом рядом.
   */
  async buildShelter(state, token) {
    const actions = this.actions;
    if (!actions.bot || !actions.bot.entity) throw new Error('я не в игре');
    const { Vec3 } = require('vec3');
    const size = state.wood >= 55 ? Number(this.settings.shelterSize) || 5 : 3;
    const height = Number(this.settings.shelterHeight) || 3;
    const center = state.base || state.pos;
    const getBlock = (pos) => actions.bot.blockAt(new Vec3(pos.x, pos.y, pos.z));
    const ignore = [];
    if (state.pos) ignore.push({ x: Math.floor(state.pos.x), y: Math.floor(state.pos.y), z: Math.floor(state.pos.z) });

    // Незаконченная стройка важнее новой площадки.
    const saved = this.memory.getFact ? this.memory.getFact('shelter_build') : null;
    let origin = null;
    let material = null;
    let sizeToBuild = size;
    if (saved && saved.origin && saved.size) {
      origin = saved.origin;
      material = saved.material || pickMaterial(state.counts);
      sizeToBuild = Number(saved.size) || size;
      this.logger.info('Стройка: продолжаю дом %d×%d на (%d, %d, %d)', sizeToBuild, sizeToBuild, origin.x, origin.y, origin.z);
    } else {
      const site = findBuildSite({ center, size, height, radius: 14, step: 2, getBlock, ignore });
      if (!site.origin) throw new Error(site.error || 'не нашёл ровного места');
      origin = site.origin;
      material = pickMaterial(state.counts);
    }
    const plan = shelterPlan({
      origin,
      material,
      size: sizeToBuild,
      height: saved && saved.height ? Number(saved.height) : height,
      torches: state.torches > 0 ? 1 : 0,
    });
    this.logger.info(
      'Стройка: домик %d×%d из %s на (%d, %d, %d)',
      plan.size,
      plan.size,
      ruLabel(material, material),
      plan.origin.x,
      plan.origin.y,
      plan.origin.z,
    );
    const requiredPlan = { ...plan, phases: plan.phases.filter((p) => !p.optional) };
    const required = requiredPlan.phases.reduce((sum, p) => sum + p.positions.length, 0);
    const already = this.builtCells(plan);
    const alreadyRequired = this.builtCells(requiredPlan).size;
    const trimmed = this.trimPlan(plan, already);
    if (alreadyRequired === required) {
      return await this._finishShelter(plan, material, alreadyRequired, state, token);
    }
    if (this.say) {
      this.say(
        already.size > 0
          ? `Продолжаю домик ${plan.size}×${plan.size} — осталось ${required - alreadyRequired} блоков 🏠`
          : `Строю домик ${plan.size}×${plan.size} из ${ruLabel(material)} 🏠`,
      );
    }
    // Запоминаем место ДО стройки: если не успеем — продолжим в следующий раз.
    this.memory.setFact('shelter_build', {
      origin: plan.origin,
      size: plan.size,
      height: plan.height,
      material,
      startedAt: new Date().toISOString(),
    });
    let result = null;
    let buildError = null;
    // В trimmed нет старых готовых клеток, но обходить, а не ломать нужно
    // весь дом, включая стены с прошлого захода.
    const release = actions._protectBuildCells
      ? actions._protectBuildCells([...plan.phases.flatMap((phase) => phase.positions), ...plan.doorCells]) : () => {};
    try {
      result = await actions.buildStructure(trimmed, token);
    } catch (error) {
      if ((error && error.name === 'CancelledError') || (token && token.cancelled)) throw error;
      buildError = error;
    } finally {
      release();
    }
    if (token) token.throwIfCancelled();
    const standing = this.builtCells(requiredPlan).size;
    const left = required - standing;
    // Ни факел, ни «допуск в 10%» не заменяют отсутствующую стену или крышу.
    // Незавершённый чертёж остаётся в памяти, и следующий заход его достроит.
    if (left > 0) {
      if (buildError && standing <= alreadyRequired) throw buildError;
      return {
        ok: true,
        summary: `На месте ${standing} из ${required} блоков, дострою потом (осталось ${left})`,
        placed: result ? result.placed || 0 : Math.max(0, standing - alreadyRequired),
      };
    }
    return await this._finishShelter(plan, material, standing, state, token);
  }

  /**
   * Дверь в проёме: живой игрок не оставляет дыру в стене.
   * Не вышло (нет досок, проём занят) — не беда, дом и без двери дом.
   */
  async _placeDoor(plan, state, token) {
    const actions = this.actions;
    const bot = actions.bot;
    if (!plan.door || !bot || !bot.entity) return null;
    const { Vec3 } = require('vec3');
    const bottom = new Vec3(plan.door.x, plan.door.y, plan.door.z);
    const existing = bot.blockAt(bottom);
    if (existing && /_door$/.test(existing.name)) return { door: plan.door, fresh: false };
    const materials = ['oak_door', 'spruce_door', 'birch_door', 'jungle_door', 'acacia_door', 'dark_oak_door', 'mangrove_door', 'cherry_door'];
    const have = materials.find((name) => (state.counts.get(name) || 0) > 0);
    let doorName = have;
    if (!doorName) {
      try {
        const made = await actions.obtainItem({ item: 'oak_door', count: 1 }, token);
        doorName = made.item || 'oak_door';
      } catch (error) {
        if (error && error.name === 'CancelledError') throw error;
        this.logger.info('Дверь не вышла: %s — дом и так стоит', errorMessage(error));
        return null;
      }
    }
    const item = bot.inventory.items().find((i) => /_door$/.test(i.name));
    if (!item) return null;
    try {
      if (token) token.throwIfCancelled();
      if (bot.entity.position.distanceTo(bottom) > 3) {
        await actions.goTo({ x: bottom.x, y: bottom.y, z: bottom.z, distance: 2 }, token);
      }
      await bot.equip(item, 'hand');
      const floor = bot.blockAt(bottom.offset(0, -1, 0));
      if (!floor) return null;
      // Дверь ставится «на верхнюю грань» блока под ней.
      await bot.placeBlock(floor, new Vec3(0, 1, 0));
      await sleep(400);
      const placed = bot.blockAt(bottom);
      if (placed && /_door$/.test(placed.name)) {
        this.logger.info('Стройка: поставил дверь (%d, %d, %d)', bottom.x, bottom.y, bottom.z);
        return { door: plan.door, fresh: true };
      }
    } catch (error) {
      if (error && error.name === 'CancelledError') throw error;
      this.logger.info('Дверь не встала: %s', errorMessage(error));
    }
    return null;
  }

  /** Дом готов: запоминаем его в памяти и переносим базу внутрь. */
  async _finishShelter(plan, material, placed, state, token) {
    const requiredPlan = { ...plan, phases: plan.phases.filter((phase) => !phase.optional) };
    const expected = requiredPlan.phases.reduce((sum, phase) => sum + phase.positions.length, 0);
    const points = plan.phases.flatMap((phase) => phase.positions);
    const release = this.actions._protectBuildCells
      ? this.actions._protectBuildCells([...points, ...(plan.doorCells || [])]) : () => {};
    try {
      if (token) token.throwIfCancelled();
      const door = await this._placeDoor(plan, state, token);
      if (token) token.throwIfCancelled();
      // Последняя проверка — после крафта/подхода к двери: путь к ней тоже
      // мог изменить мир. Число из журнала стройки за готовый дом не принимаем.
      const present = this.builtCells(requiredPlan).size;
      if (present !== expected) {
        this.memory.setFact('shelter_build', {
          origin: plan.origin, size: plan.size, height: plan.height, material,
          startedAt: new Date().toISOString(),
        });
        return { ok: true, summary: `На месте ${present} из ${expected} блоков, дострою потом (осталось ${expected - present})` };
      }
      const fact = {
        origin: plan.origin, size: plan.size, height: plan.height, material,
        placed: present, complete: true,
        door: door ? door.door : plan.door || null,
        inside: plan.inside || null,
        builtAt: new Date().toISOString(),
      };
      this.memory.setFact('shelter', fact);
      if (this.memory.deleteFact) this.memory.deleteFact('shelter_build');
      else this.memory.setFact('shelter_build', null);
      const inside = plan.inside
        ? { x: plan.inside.x + 0.5, y: plan.inside.y, z: plan.inside.z + 0.5 }
        : state.base;
      if (inside) this.memory.setBase(inside, 'дом');
      return { ok: true, summary: `Построил домик ${plan.size}×${plan.size} из ${ruLabel(material)}` };
    } finally {
      release();
    }
  }

  /** Что бот делал в последнее время — для чата и отладки. */
  recentSummary(limit = 3) {
    return this.history.slice(-limit).map((item) => item.summary).join('; ');
  }
}

module.exports = { Life, buildGoals, readState, gearScore, describeDrops, LOGS, PLANKS, SAFE_AT_LOW_HP };
