'use strict';

const { CancelledError, truncate, errorMessage } = require('./utils');
const { ActionError } = require('./actions');

function num(value, def, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

function str(value, max = 80) {
  if (value == null) return null;
  return String(value).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}

/**
 * Tools — игровые инструменты ИИ. Нейросеть не исполняет код: она вызывает
 * только перечисленные ниже функции с проверенными аргументами.
 */
const TOOL_DEFS = [
  {
    name: 'get_state',
    description: 'Состояние мира и бота: позиция, здоровье, еда, инвентарь, игроки, враги, база, задача.',
    parameters: { type: 'object', properties: {} },
    run: async (_args, ctx) => ctx.actions.state({ task: ctx.task ? ctx.task.describe() : null }),
  },
  {
    name: 'find_blocks',
    description: 'Найти блоки поблизости и получить координаты. Пример: block="oak_log".',
    parameters: {
      type: 'object',
      properties: {
        block: { type: 'string', description: 'id блока, например oak_log, stone, iron_ore' },
        radius: { type: 'number', description: 'радиус поиска в блоках (по умолчанию 48)' },
        count: { type: 'number', description: 'сколько блоков вернуть (до 32)' },
      },
      required: ['block'],
    },
    run: async (args, ctx) => ctx.actions.findBlocks({ block: args.block, radius: num(args.radius, 48, 8, 128), count: num(args.count, 12, 1, 32) }, ctx.token),
  },
  {
    name: 'mine_block',
    description: 'Добыть блоки и подобрать дроп. Сам подберёт/сделает нужную кирку. Пример: block="oak_log", count=4.',
    parameters: {
      type: 'object',
      properties: {
        block: { type: 'string', description: 'id блока, например oak_log, stone, coal_ore' },
        count: { type: 'number', description: 'сколько блоков добыть (по умолчанию 1)' },
        radius: { type: 'number', description: 'радиус поиска' },
      },
      required: ['block'],
    },
    run: async (args, ctx) => ctx.actions.mineBlock({ block: args.block, count: num(args.count, 1, 1, 128), radius: num(args.radius, 48, 8, 128) }, ctx.token),
  },
  {
    name: 'get_item',
    description: 'Получить предмет в нужном количестве: скрафтит или добудет всю цепочку (брёвна→доски→палки→верстак→кирка). Пример: item="stone_pickaxe", count=1.',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: 'id предмета, например stone_pickaxe, oak_planks, torch, bread' },
        count: { type: 'number', description: 'сколько штук нужно (по умолчанию 1)' },
      },
      required: ['item'],
    },
    run: async (args, ctx) => ctx.actions.obtainItem({ item: args.item, count: num(args.count, 1, 1, 256) }, ctx.token),
  },
  {
    name: 'place_block',
    description:
      'Поставить блоки в координаты. Один блок: block="cobblestone", x=100, y=64, z=-5. ' +
      'Стена/платформа: from="100 64 -5", to="104 66 -5" — заполнит весь объём (снизу вверх). ' +
      'Блоки бот добудет сам, если их нет.',
    parameters: {
      type: 'object',
      properties: {
        block: { type: 'string', description: 'id блока: cobblestone, oak_planks, dirt, glass' },
        count: { type: 'number', description: 'сколько блоков подряд от точки x,y,z (по умолчанию 1)' },
        x: { type: 'number', description: 'координата X (для одного блока)' },
        y: { type: 'number', description: 'координата Y (для одного блока)' },
        z: { type: 'number', description: 'координата Z (для одного блока)' },
        from: { type: 'string', description: 'угол области: "100 64 -5" — вместе с to строит весь объём' },
        to: { type: 'string', description: 'второй угол области: "104 66 -5"' },
        positions: { type: 'string', description: 'список клеток через ";" — "100 64 -5; 101 64 -5"' },
      },
      required: ['block'],
    },
    run: async (args, ctx) => {
      let positions = null;
      if (typeof args.positions === 'string' && args.positions.trim()) {
        positions = args.positions
          .split(';')
          .map((part) => part.trim())
          .filter(Boolean)
          .map((part) => {
            const coords = require('./actions').Actions.parseCoords(part);
            if (!coords) throw new ActionError(`Не понял координаты «${part}»`);
            return coords;
          });
      }
      if (!positions) {
        if (args.from && args.to) {
          positions = null; // возьмём box через from/to в самом действии
        } else if ([args.x, args.y, args.z].every((v) => Number.isFinite(v))) {
          positions = [{ x: args.x, y: args.y, z: args.z }];
        } else {
          throw new ActionError('Нужны координаты: x,y,z или from/to', {
            hint: 'пример: block="cobblestone", x=100, y=64, z=-5',
          });
        }
      }
      return ctx.actions.placeBlocks(
        { block: args.block, positions, from: args.from, to: args.to, count: num(args.count, 1, 1, 128) },
        ctx.token,
      );
    },
  },
  {
    name: 'go_to',
    description: 'Пойти к игроку (player) или координатам (x,y,z). follow=true — следовать за игроком постоянно.',
    parameters: {
      type: 'object',
      properties: {
        player: { type: 'string', description: 'ник игрока' },
        x: { type: 'number' },
        y: { type: 'number' },
        z: { type: 'number' },
        follow: { type: 'boolean', description: 'следовать постоянно, а не дойти один раз' },
        distance: { type: 'number', description: 'на каком расстоянии остановиться (по умолчанию 2)' },
      },
      required: [],
    },
    run: async (args, ctx) => {
      // Модели любят писать player: 0 или «игрок» вместо ника. Такой «ник» не
      // существует, и бот отвечал «Игрок 0 не в сети». Подставляем того, кто просил.
      const asked = str(args.player);
      // Координаты важнее: «иди на 100 64 -5» не должно превращаться в «иди к игроку».
      const hasCoords = [args.x, args.y, args.z].every((v) => Number.isFinite(v));
      const resolved = hasCoords ? '' : resolvePlayerName(asked, ctx);
      if (resolved && asked && resolved !== asked) {
        ctx.actions.logger?.debug?.('go_to: «%s» → %s', asked, resolved);
      }
      return ctx.actions.goTo(
        { player: resolved, x: args.x, y: args.y, z: args.z, follow: !!args.follow, distance: num(args.distance, 2, 1, 8) },
        ctx.token,
      );
    },
  },
  {
    name: 'equip_item',
    description: 'Взять предмет/инструмент в руку. Пример: item="stone_pickaxe".',
    parameters: { type: 'object', properties: { item: { type: 'string' } }, required: ['item'] },
    run: async (args, ctx) => ctx.actions.equipItem({ item: args.item }, ctx.token),
  },
  {
    name: 'give_item',
    description: 'Передать предмет игроку: подойдёт и выбросит вещи. Пример: item="stone_pickaxe", count=1.',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string' },
        count: { type: 'number' },
        player: { type: 'string', description: 'ник (по умолчанию владелец)' },
      },
      required: ['item'],
    },
    run: async (args, ctx) => ctx.actions.giveItem({ item: args.item, count: num(args.count, 1, 1, 256), player: str(args.player) }, ctx.token),
  },
  {
    name: 'eat_food',
    description: 'Поесть, если голоден (возьмёт лучшую еду из инвентаря).',
    parameters: { type: 'object', properties: {} },
    run: async (_args, ctx) => ctx.actions.eatFood(ctx.token),
  },
  {
    name: 'attack',
    description: 'Атаковать ближайшего враждебного моба (без target) или моба с указанным именем.',
    parameters: { type: 'object', properties: { target: { type: 'string', description: 'например zombie или creeper' } }, required: [] },
    run: async (args, ctx) => ctx.actions.attack({ target: str(args.target) }, ctx.token),
  },
  {
    name: 'hunt',
    description: 'Поохотиться на животных ради мяса/шерсти. Пример: count=2.',
    parameters: {
      type: 'object',
      properties: { count: { type: 'number' }, animal: { type: 'string', description: 'cow, pig, chicken, sheep, rabbit' } },
      required: [],
    },
    run: async (args, ctx) => ctx.actions.hunt({ count: num(args.count, 1, 1, 16), animal: str(args.animal) }, ctx.token),
  },
  {
    name: 'explore',
    description: 'Пойти исследовать мир (искать деревья, руду, животных). Пример: distance=32.',
    parameters: { type: 'object', properties: { distance: { type: 'number' } }, required: [] },
    run: async (args, ctx) => ctx.actions.explore({ distance: num(args.distance, 32, 8, 200) }, ctx.token),
  },
  {
    name: 'remember',
    description: 'Запомнить факт навсегда. key="base" сохраняет текущую позицию как базу. Пример: key="owner_likes", value="камень".',
    parameters: {
      type: 'object',
      properties: { key: { type: 'string' }, value: { type: 'string' } },
      required: ['key'],
    },
    run: async (args, ctx) => ctx.actions.remember({ key: args.key, value: args.value }, ctx.token),
  },
  {
    name: 'say',
    description: 'Написать игроку в чат (коротко, по-русски).',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    run: async (args, ctx) => {
      const text = str(args.text, 240);
      if (!text) throw new ActionError('Пустой текст');
      ctx.say(text);
      return { ok: true, said: text };
    },
  },
  {
    name: 'stop',
    description: 'Остановить движение, копание и текущие действия.',
    parameters: { type: 'object', properties: {} },
    run: async (_args, ctx) => ctx.actions.stop('по команде ИИ'),
  },
  {
    name: 'finish',
    description: 'Завершить задачу и ответить игроку. summary — короткий отчёт по-русски, success — получилось ли.',
    parameters: {
      type: 'object',
      properties: {
        success: { type: 'boolean' },
        summary: { type: 'string', description: 'короткий отчёт игроку, 1-2 предложения' },
      },
      required: ['summary'],
    },
    run: async (args, ctx) => {
      ctx.tools.finished = { success: args.success !== false, summary: str(args.summary, 400) || 'Готово' };
      return { ok: true, finished: true };
    },
  },
];

const AUTONOMY_SAFE = new Set([
  'get_state',
  'find_blocks',
  'mine_block',
  'get_item',
  'eat_food',
  'attack',
  'hunt',
  'explore',
  'remember',
  'say',
  'stop',
  'go_to',
]);

/**
 * Группы инструментов для промпта: модели 1.5B проще выбирать из короткого
 * сгруппированного списка, чем из плоского перечисления на 15 строк.
 */
const TOOL_GROUPS = [
  ['Достать', ['get_item', 'mine_block', 'find_blocks']],
  ['Строить', ['place_block']],
  ['Двигаться', ['go_to', 'explore', 'stop']],
  ['Бой и еда', ['attack', 'hunt', 'eat_food']],
  ['Вещи', ['equip_item', 'give_item']],
  ['Прочее', ['get_state', 'remember', 'say']],
  ['Итог', ['finish']],
];

/** Короткие пояснения для таблицы в промпте: только там, где имя не говорит само за себя. */
const TABLE_HINTS = {
  get_item: 'сам скрафтит или добудет по цепочке',
  mine_block: 'добыть блоки',
  find_blocks: 'где лежат блоки',
  place_block: 'поставить блоки в координаты (от/до — стена)',
  go_to: 'идти/следовать за игроком',
  explore: 'поискать вокруг',
  stop: 'остановиться',
  attack: 'отбиться от моба',
  hunt: 'охота на еду',
  eat_food: 'поесть',
  equip_item: 'взять в руку',
  give_item: 'отдать игроку',
  get_state: 'обстановка и инвентарь',
  remember: 'запомнить факт или базу',
  say: 'сказать игроку в чат',
  finish: 'закончить задачу и ответить',
};

/**
 * Приводит аргумент player к реальному нику.
 *  - точное совпадение с игроком в сети — оставляем как есть;
 *  - пусто, число или «игрок/owner/мне» — берём того, кто дал команду;
 *  - незнакомый ник оставляем: авось он просто далеко (там своя подсказка).
 */
function resolvePlayerName(raw, ctx) {
  const name = String(raw == null ? '' : raw).trim();
  const actions = ctx.actions || {};
  const requester = String(ctx.player == null ? '' : ctx.player).trim();
  const online = (nick) => (typeof actions.hasOnlinePlayer === 'function' ? actions.hasOnlinePlayer(nick) : false);
  if (name && online(name)) return name;
  const junk = !name || /^\d+$/.test(name) || /^(игрок|игрока|player|owner|хозяин|мне|me|кто-то)$/i.test(name);
  if (junk && requester && (online(requester) || typeof actions.hasOnlinePlayer !== 'function')) return requester;
  return name;
}

class Tools {
  constructor({ actions, world, memory, planner, config, logger }) {
    this.actions = actions;
    this.world = world;
    this.memory = memory;
    this.planner = planner;
    this.config = config;
    this.logger = logger;
    this.finished = null;
    this._byName = new Map(TOOL_DEFS.map((def) => [def.name, def]));
    this.calls = 0;
  }

  reset() {
    this.finished = null;
    this.calls = 0;
  }

  /** Есть ли такой инструмент (модель иногда выдумывает имена вроде get_tree). */
  has(name) {
    return this._byName.has(String(name || '').trim());
  }

  /** Все доступные имена — для подсказки модели, когда она выдумала инструмент. */
  names() {
    return TOOL_DEFS.map((d) => d.name);
  }

  /** Схема инструментов для Ollama / OpenAI-совместимого tool calling. */
  ollamaTools({ autonomy = false } = {}) {
    return TOOL_DEFS.filter((def) => !autonomy || AUTONOMY_SAFE.has(def.name)).map((def) => ({
      type: 'function',
      function: {
        name: def.name,
        description: def.description,
        parameters: def.parameters,
      },
    }));
  }

  /** Краткая шпаргалка для системного промпта (маленькие модели любят напоминания). */
  cheatSheet({ autonomy = false } = {}) {
    const lines = {
      get_state: 'обстановка/инвентарь',
      find_blocks: 'где блоки',
      place_block: 'построить в координатах',
      mine_block: 'добыть блоки',
      get_item: 'получить предмет (крафт+добыча)',
      go_to: 'идти/следовать',
      equip_item: 'взять в руку',
      give_item: 'отдать игроку',
      eat_food: 'поесть',
      attack: 'отбиться от моба',
      hunt: 'охота на еду',
      explore: 'исследовать',
      remember: 'запомнить факт/базу',
      say: 'сказать в чат',
      stop: 'остановиться',
      finish: 'закончить задачу',
    };
    return TOOL_DEFS.filter((d) => !autonomy || AUTONOMY_SAFE.has(d.name))
      .map((d) => `${d.name} — ${lines[d.name] || d.description}`)
      .join('; ');
  }

  /** «имя(парам*)» — сигнатура инструмента для промпта. */
  _signature(def) {
    const props = Object.keys(def.parameters.properties || {});
    const required = new Set(def.parameters.required || []);
    return `${def.name}(${props.map((key) => (required.has(key) ? `${key}*` : key)).join(', ')})`;
  }

  /**
   * Полная таблица инструментов по группам — для системного промпта.
   * Генерируется из схем, поэтому список в промпте не разъедется с кодом.
   */
  toolTable({ autonomy = false } = {}) {
    const available = TOOL_DEFS.map((d) => d.name).filter((name) => !autonomy || AUTONOMY_SAFE.has(name));
    const rows = TOOL_GROUPS.map(([title, names]) => [title, names.filter((name) => available.includes(name))])
      .filter(([, names]) => names.length > 0)
      .map(([title, names]) =>
        `${title}: ${names
          .map((name) => {
            const hint = TABLE_HINTS[name];
            return `${this._signature(this._byName.get(name))}${hint ? ` — ${hint}` : ''}`;
          })
          .join('; ')}`,
      );
    return ['ИНСТРУМЕНТЫ (значок * — обязательный параметр):', ...rows].join('\n');
  }

  async execute(name, rawArgs, ctx = {}) {
    const def = this._byName.get(name);
    const callCtx = { ...ctx, tools: this, actions: ctx.actions || this.actions, say: ctx.say || (() => {}) };
    if (!def) {
      return {
        ok: false,
        error: `Неизвестный инструмент «${name}»`,
        available: TOOL_DEFS.map((d) => d.name),
      };
    }
    let args = rawArgs;
    if (typeof args === 'string') {
      try {
        args = args.trim() ? JSON.parse(args) : {};
      } catch (_) {
        return { ok: false, error: 'Аргументы инструмента должны быть JSON-объектом' };
      }
    }
    if (args == null) args = {};
    if (typeof args !== 'object' || Array.isArray(args)) {
      return { ok: false, error: 'Аргументы инструмента должны быть объектом' };
    }
    // оставляем только объявленные параметры и приводим типы
    const clean = {};
    const properties = def.parameters.properties || {};
    for (const [key, spec] of Object.entries(properties)) {
      const value = args[key];
      if (value == null) continue;
      if (spec.type === 'number' || spec.type === 'integer') {
        const n = Number(value);
        if (Number.isFinite(n)) clean[key] = n;
      } else if (spec.type === 'boolean') {
        clean[key] = value === true || value === 'true' || value === 1 || value === '1';
      } else if (Array.isArray(value)) {
        // Модель иногда присылает массив вместо строки: [{x,y,z}, …] или ["100 64 -5"].
        // Склеиваем в строку, а не в «[object Object]».
        clean[key] = value
          .map((item) =>
            item && typeof item === 'object'
              ? [item.x, item.y, item.z].filter((v) => v != null).join(' ')
              : String(item),
          )
          .join('; ');
      } else {
        clean[key] = String(value);
      }
    }
    // Позиционные аргументы из текстового вызова (get_item("oak_log", 4)):
    // раскладываем по порядку объявленных параметров, сначала обязательные.
    if (Array.isArray(args._args) && args._args.length > 0) {
      const requiredKeys = [...(def.parameters.required || [])];
      const optionalKeys = Object.keys(properties).filter((key) => !requiredKeys.includes(key));
      const slots = [...requiredKeys, ...optionalKeys];
      args._args.forEach((value, index) => {
        const slot = slots[index];
        if (slot && clean[slot] == null) clean[slot] = value;
      });
    }
    for (const required of def.parameters.required || []) {
      if (clean[required] == null || clean[required] === '') {
        return { ok: false, error: `Нужен параметр «${required}»`, tool: name };
      }
    }
    this.calls += 1;
    // Из середины долгого действия (поиск леса, вылазки) бот должен уметь сказать игроку,
    // что происходит — иначе выглядит, будто он молча залип.
    if (callCtx.actions && typeof callCtx.actions.setNotifier === 'function') {
      callCtx.actions.setNotifier(callCtx.say);
    }
    try {
      const result = await def.run(clean, callCtx);
      const normalized = result && typeof result === 'object' ? result : { ok: true, result };
      if (name === 'mine_block' && normalized.ok && normalized.mined > 0) {
        this.memory?.addStat('blocksMined', normalized.mined);
      }
      return normalized;
    } catch (error) {
      if (error instanceof CancelledError) {
        return { ok: false, cancelled: true, error: 'Задача отменена' };
      }
      if (error instanceof ActionError) {
        const details = error.details || {};
        return {
          ok: false,
          error: error.message || 'не смог выполнить действие',
          details,
          ...(details.hint ? { hint: details.hint } : {}),
        };
      }
      this.logger?.warn('Инструмент %s упал: %s', name, error.stack || error.message);
      return { ok: false, error: truncate(errorMessage(error), 300) };
    }
  }
}

module.exports = { Tools, TOOL_DEFS, AUTONOMY_SAFE, resolvePlayerName };
