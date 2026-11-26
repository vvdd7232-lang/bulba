'use strict';

/** Общие утилиты: отмена, таймауты, мьютексы, нормализация имён предметов. */

class CancelledError extends Error {
  constructor(reason = 'задача отменена') {
    super(reason);
    this.name = 'CancelledError';
    this.cancelled = true;
  }
}

class CancelToken {
  constructor() {
    this.cancelled = false;
    this.reason = null;
    this._handlers = new Set();
  }

  cancel(reason = 'отменено') {
    if (this.cancelled) return;
    this.cancelled = true;
    this.reason = reason;
    for (const fn of [...this._handlers]) {
      try {
        fn(reason);
      } catch (_) {
        /* обработчик не должен ломать отмену */
      }
    }
    this._handlers.clear();
  }

  onCancel(fn) {
    if (this.cancelled) {
      try {
        fn(this.reason);
      } catch (_) {
        /* ignore */
      }
      return () => {};
    }
    this._handlers.add(fn);
    return () => this._handlers.delete(fn);
  }

  throwIfCancelled() {
    if (this.cancelled) throw new CancelledError(this.reason || 'отменено');
  }
}

class Mutex {
  constructor() {
    this._locked = false;
    this._waiters = [];
  }

  get locked() {
    return this._locked;
  }

  async acquire() {
    if (!this._locked) {
      this._locked = true;
      return () => this.release();
    }
    await new Promise((resolve) => this._waiters.push(resolve));
    return () => this.release();
  }

  tryAcquire() {
    if (this._locked) return null;
    this._locked = true;
    return () => this.release();
  }

  release() {
    if (this._waiters.length > 0) {
      const next = this._waiters.shift();
      next(); // владение переходит ожидающему, блокировка остаётся
    } else {
      this._locked = false;
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, ms, label = 'операция') {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`таймаут: ${label} (${Math.round(ms / 1000)} с)`)), ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function toInt(value, def, min = -Infinity, max = Infinity) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return def;
  return clamp(n, min, max);
}

function toNumber(value, def, min = -Infinity, max = Infinity) {
  const n = Number(value);
  if (!Number.isFinite(n)) return def;
  return clamp(n, min, max);
}

function truncate(text, max = 1000) {
  const s = String(text == null ? '' : text);
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/** Очищает текст для игрового чата: без §-кодов, переводов строк и мусора. */
function sanitizeChat(text, max = 240) {
  let s = String(text == null ? '' : text)
    .replace(/§[0-9a-fk-or]/gi, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\r?\n+/g, ' | ')
    // Markdown-разметку выкидываем, но «_», «~» и «#» — это часть ника
    // (0_Nexis), координат (~10) и названий предметов, их трогать нельзя.
    .replace(/`+/g, '')
    .replace(/\*+/g, '')
    .replace(/(^|\s)#{1,6}\s+/g, '$1')
    .replace(/(^|\s)>\s?/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (s.length > max) s = s.slice(0, max - 1).trimEnd() + '…';
  return s;
}

const RU_ITEM_ALIASES = {
  дерево: 'oak_log',
  бревно: 'oak_log',
  бревна: 'oak_log',
  бревёшка: 'oak_log',
  дуб: 'oak_log',
  берёза: 'birch_log',
  береза: 'birch_log',
  ель: 'spruce_log',
  сосна: 'spruce_log',
  тропическое_дерево: 'jungle_log',
  акация: 'acacia_log',
  доски: 'oak_planks',
  доска: 'oak_planks',
  палки: 'stick',
  палка: 'stick',
  верстак: 'crafting_table',
  печь: 'furnace',
  печка: 'furnace',
  сундук: 'chest',
  факел: 'torch',
  факелы: 'torch',
  уголь: 'coal',
  железо: 'iron_ingot',
  железная_руда: 'iron_ore',
  золото: 'gold_ingot',
  алмаз: 'diamond',
  алмазы: 'diamond',
  камень: 'cobblestone',
  булыжник: 'cobblestone',
  земля: 'dirt',
  песок: 'sand',
  гравий: 'gravel',
  глина: 'clay_ball',
  еда: 'bread',
  хлеб: 'bread',
  яблоко: 'apple',
  мясо: 'beef',
  говядина: 'beef',
  свинина: 'porkchop',
  курица: 'chicken',
  баранина: 'mutton',
  кролик: 'rabbit',
  шерсть: 'white_wool',
  кровать: 'red_bed',
  лук: 'bow',
  стрелы: 'arrow',
  стрела: 'arrow',
  ведро: 'bucket',
  мотыга: 'wooden_hoe',
  удочка: 'fishing_rod',
  щит: 'shield',
  кожа: 'leather',
  перо: 'feather',
  кость: 'bone',
  нить: 'string',
  порох: 'gunpowder',
  снежок: 'snowball',
  обсидиан: 'obsidian',
  кирка: 'wooden_pickaxe',
  топор: 'wooden_axe',
  лопата: 'wooden_shovel',
  меч: 'wooden_sword',
};

// Грубые основы слов: помогают понять падежи («брёвен», «каменную кирку», «досок»).
const RU_STEM_ITEMS = [
  ['бревн', 'oak_log'],
  ['бревен', 'oak_log'],
  ['брёвн', 'oak_log'],
  ['доск', 'oak_planks'],
  ['досок', 'oak_planks'],
  ['палк', 'stick'],
  ['палок', 'stick'],
  ['верстак', 'crafting_table'],
  ['факел', 'torch'],
  ['угол', 'coal'],
  ['угля', 'coal'],
  ['булыж', 'cobblestone'],
  ['камн', 'cobblestone'],
  ['песок', 'sand'],
  ['песк', 'sand'],
  ['земл', 'dirt'],
  ['грави', 'gravel'],
  ['глин', 'clay_ball'],
  ['хлеб', 'bread'],
  ['яблок', 'apple'],
  ['говядин', 'beef'],
  ['свинин', 'porkchop'],
  ['куриц', 'chicken'],
  ['баранин', 'mutton'],
  ['шерст', 'white_wool'],
  ['желез', 'iron_ingot'],
  ['алмаз', 'diamond'],
  ['золот', 'gold_ingot'],
  ['морков', 'carrot'],
  ['картош', 'potato'],
  ['пшениц', 'wheat'],
  ['семен', 'wheat_seeds'],
  ['семян', 'wheat_seeds'],
  ['снеж', 'snowball'],
  ['обсидиан', 'obsidian'],
  ['кож', 'leather'],
  ['перь', 'feather'],
  ['перо', 'feather'],
  ['сундук', 'chest'],
];

const RU_STEM_BLOCKS = [
  ['бревн', 'oak_log'],
  ['бревен', 'oak_log'],
  ['доск', 'oak_planks'],
  ['досок', 'oak_planks'],
  ['камн', 'stone'],
  ['булыж', 'cobblestone'],
  ['уголь', 'coal_ore'],
  ['угля', 'coal_ore'],
  ['угол', 'coal_ore'],
  ['желез', 'iron_ore'],
  ['алмаз', 'diamond_ore'],
  ['золот', 'gold_ore'],
  ['песок', 'sand'],
  ['песк', 'sand'],
  ['земл', 'dirt'],
  ['глин', 'clay'],
  ['трав', 'grass_block'],
  ['грави', 'gravel'],
  ['обсидиан', 'obsidian'],
];

const RU_MATERIAL_PREFIX = [
  ['незерит', 'netherite'],
  ['алмазн', 'diamond'],
  ['золот', 'golden'],
  ['железн', 'iron'],
  ['каменн', 'stone'],
  ['деревянн', 'wooden'],
];

const RU_TOOL_STEMS = [
  ['кирк', 'pickaxe'],
  ['топор', 'axe'],
  ['лопат', 'shovel'],
  ['меч', 'sword'],
  ['мотыг', 'hoe'],
];

const RU_BLOCK_ALIASES = {
  камень: 'stone',
  булыжник: 'cobblestone',
  дерево: 'oak_log',
  дуб: 'oak_log',
  берёза: 'birch_log',
  береза: 'birch_log',
  ель: 'spruce_log',
  уголь: 'coal_ore',
  железо: 'iron_ore',
  железная_руда: 'iron_ore',
  алмаз: 'diamond_ore',
  алмазы: 'diamond_ore',
  золото: 'gold_ore',
  песок: 'sand',
  земля: 'dirt',
  гравий: 'gravel',
  глина: 'clay',
  трава: 'grass_block',
  листва: 'oak_leaves',
  вода: 'water',
  лава: 'lava',
  обсидиан: 'obsidian',
  верстак: 'crafting_table',
};

function normalizeName(raw) {
  if (raw == null) return '';
  return String(raw)
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/^minecraft:/, '')
    .replace(/[^\p{L}\p{N}_\s-]/gu, ' ')
    .trim()
    .replace(/[\s-]+/g, '_');
}

/** Пытается понять русское/английское название предмета и вернуть id из minecraft-data. */
function resolveItemName(raw, mcData) {
  const norm = normalizeName(raw);
  if (!norm) return null;
  if (mcData.itemsByName[norm]) return norm;

  const alias = RU_ITEM_ALIASES[norm];
  if (alias && mcData.itemsByName[alias]) return alias;

  // Составные названия: «каменная кирка», «железный меч»...
  for (const [stem, tool] of RU_TOOL_STEMS) {
    if (norm.includes(stem)) {
      let material = 'wooden';
      for (const [mStem, mValue] of RU_MATERIAL_PREFIX) {
        if (norm.includes(mStem)) {
          material = mValue;
          break;
        }
      }
      const candidate = `${material}_${tool}`;
      if (mcData.itemsByName[candidate]) return candidate;
    }
  }

  // Попробуем по отдельным словам («дубовые доски» и т.п.)
  for (const word of norm.split('_')) {
    const a = RU_ITEM_ALIASES[word];
    if (a && mcData.itemsByName[a]) return a;
  }

  // Падежи и словоформы: «брёвен», «досок», «каменную кирку»
  for (const [stem, item] of RU_STEM_ITEMS) {
    if (norm.includes(stem) && mcData.itemsByName[item]) return item;
  }

  // Простые эвристики для английских названий
  const stripped = norm.replace(/s$/, '');
  if (mcData.itemsByName[stripped]) return stripped;
  if (mcData.itemsByName[`${norm}_log`]) return `${norm}_log`;
  if (mcData.itemsByName[`${norm}_planks`]) return `${norm}_planks`;
  return null;
}

function resolveBlockName(raw, mcData) {
  const norm = normalizeName(raw);
  if (!norm) return null;
  if (mcData.blocksByName[norm]) return norm;
  const alias = RU_BLOCK_ALIASES[norm] || RU_ITEM_ALIASES[norm];
  if (alias && mcData.blocksByName[alias]) return alias;
  for (const [stem] of RU_TOOL_STEMS) {
    if (norm.includes(stem)) return null; // инструмент — не блок
  }
  for (const word of norm.split('_')) {
    const a = RU_BLOCK_ALIASES[word] || RU_ITEM_ALIASES[word];
    if (a && mcData.blocksByName[a]) return a;
  }
  for (const [stem, block] of RU_STEM_BLOCKS) {
    if (norm.includes(stem) && mcData.blocksByName[block]) return block;
  }
  if (mcData.blocksByName[`${norm}_ore`]) return `${norm}_ore`;
  return null;
}

const RU_LABELS = {
  oak_log: 'дубовое бревно',
  birch_log: 'берёзовое бревно',
  spruce_log: 'еловое бревно',
  oak_planks: 'дубовые доски',
  birch_planks: 'берёзовые доски',
  spruce_planks: 'еловые доски',
  stick: 'палки',
  crafting_table: 'верстак',
  furnace: 'печь',
  chest: 'сундук',
  torch: 'факелы',
  cobblestone: 'булыжник',
  stone: 'камень',
  coal: 'уголь',
  iron_ingot: 'железный слиток',
  iron_ore: 'железная руда',
  raw_iron: 'сырое железо',
  raw_gold: 'сырое золото',
  raw_copper: 'сырая медь',
  gold_ingot: 'золотой слиток',
  copper_ingot: 'медный слиток',
  charcoal: 'древесный уголь',
  glass: 'стекло',
  cooked_porkchop: 'жареная свинина',
  cooked_beef: 'стейк',
  steak: 'стейк',
  cooked_chicken: 'жареная курица',
  cooked_mutton: 'жареная баранина',
  diamond: 'алмаз',
  diamond_ore: 'алмазная руда',
  wooden_pickaxe: 'деревянная кирка',
  stone_pickaxe: 'каменная кирка',
  iron_pickaxe: 'железная кирка',
  diamond_pickaxe: 'алмазная кирка',
  wooden_axe: 'деревянный топор',
  stone_axe: 'каменный топор',
  iron_axe: 'железный топор',
  wooden_shovel: 'деревянная лопата',
  stone_shovel: 'каменная лопата',
  wooden_sword: 'деревянный меч',
  stone_sword: 'каменный меч',
  iron_sword: 'железный меч',
  bread: 'хлеб',
  apple: 'яблоко',
  beef: 'говядина',
  porkchop: 'свинина',
  chicken: 'курица',
  mutton: 'баранина',
  leather: 'кожа',
  white_wool: 'шерсть',
  dirt: 'земля',
  sand: 'песок',
  gravel: 'гравий',
  clay_ball: 'глина',
  baked_potato: 'печёная картошка',
  potato: 'картошка',
  wheat: 'пшеница',
  wheat_seeds: 'семена пшеницы',
};

/* ---------- читаемые названия инструментов и оружия ---------- */

const TOOL_TIERS = {
  wooden: { m: 'деревянный', f: 'деревянная', pl: 'деревянные' },
  stone: { m: 'каменный', f: 'каменная', pl: 'каменные' },
  copper: { m: 'медный', f: 'медная', pl: 'медные' },
  iron: { m: 'железный', f: 'железная', pl: 'железные' },
  golden: { m: 'золотой', f: 'золотая', pl: 'золотые' },
  diamond: { m: 'алмазный', f: 'алмазная', pl: 'алмазные' },
  netherite: { m: 'незеритовый', f: 'незеритовая', pl: 'незеритовые' },
};

// род инструмента: [род, существительное]
const TOOL_KINDS = {
  pickaxe: ['f', 'кирка'],
  axe: ['m', 'топор'],
  shovel: ['f', 'лопата'],
  hoe: ['f', 'мотыга'],
  sword: ['m', 'меч'],
  helmet: ['m', 'шлем'],
  chestplate: ['m', 'нагрудник'],
  leggings: ['pl', 'штаны'],
  boots: ['pl', 'ботинки'],
};

/* ---------- читаемые русские названия любых предметов (в т.ч. всех пород дерева) ---------- */

const WOOD_SPECIES = {
  oak: { m: 'дубовый', f: 'дубовая', n: 'дубовое', pl: 'дубовые' },
  dark_oak: { m: 'тёмно-дубовый', f: 'тёмно-дубовая', n: 'тёмно-дубовое', pl: 'тёмно-дубовые' },
  pale_oak: { m: 'бледно-дубовый', f: 'бледно-дубовая', n: 'бледно-дубовое', pl: 'бледно-дубовые' },
  birch: { m: 'берёзовый', f: 'берёзовая', n: 'берёзовое', pl: 'берёзовые' },
  spruce: { m: 'еловый', f: 'еловая', n: 'еловое', pl: 'еловые' },
  jungle: { m: 'тропический', f: 'тропическая', n: 'тропическое', pl: 'тропические' },
  acacia: { m: 'акациевый', f: 'акациевая', n: 'акациевое', pl: 'акациевые' },
  cherry: { m: 'вишнёвый', f: 'вишнёвая', n: 'вишнёвое', pl: 'вишнёвые' },
  mangrove: { m: 'мангровый', f: 'мангровая', n: 'мангровое', pl: 'мангровые' },
  bamboo: { m: 'бамбуковый', f: 'бамбуковая', n: 'бамбуковое', pl: 'бамбуковые' },
  crimson: { m: 'багровый', f: 'багровая', n: 'багровое', pl: 'багровые' },
  warped: { m: 'искажённый', f: 'искажённая', n: 'искажённое', pl: 'искажённые' },
};

// вид блока → [род, «существительное»]; род: m/f/n/pl — для согласования прилагательного
const WOOD_KINDS = {
  log: ['n', 'бревно'],
  wood: ['f', 'древесина'],
  planks: ['pl', 'доски'],
  sapling: ['m', 'саженец'],
  leaves: ['f', 'листва'],
  slab: ['f', 'плита'],
  stairs: ['pl', 'ступени'],
  fence: ['m', 'забор'],
  fence_gate: ['f', 'калитка'],
  door: ['f', 'дверь'],
  trapdoor: ['m', 'люк'],
  boat: ['f', 'лодка'],
  chest_boat: ['f', 'лодка с сундуком'],
  sign: ['f', 'табличка'],
  hanging_sign: ['f', 'подвесная табличка'],
  button: ['f', 'кнопка'],
  pressure_plate: ['f', 'нажимная плита'],
};

/**
 * Название предмета по-русски. Понимает любые породы дерева (dark_oak_log → «тёмно-дубовое бревно»)
 * и не оставляет в чате внутренних id вида «darkoaklog».
 */
function ruLabel(name) {
  const id = String(name || '');
  if (RU_LABELS[id]) return RU_LABELS[id];
  const grown = woodLabel(id) || toolLabel(id);
  if (grown) return grown;
  return id.replace(/_/g, ' ');
}

/** «iron_sword» → «железный меч», «diamond_pickaxe» → «алмазная кирка». */
function toolLabel(id) {
  const m = /^([a-z]+)_(pickaxe|axe|shovel|hoe|sword|helmet|chestplate|leggings|boots)$/.exec(id);
  if (!m) return null;
  const tier = TOOL_TIERS[m[1]];
  const kind = TOOL_KINDS[m[2]];
  if (!tier || !kind) return null;
  return `${tier[kind[0]]} ${kind[1]}`;
}

/** «<порода>_<вид>» → русское название, иначе null. */
function woodLabel(id) {
  const m = /^([a-z_]+)_(log|wood|planks|sapling|leaves|slab|stairs|fence_gate|fence|door|trapdoor|chest_boat|boat|hanging_sign|sign|button|pressure_plate)$/.exec(id);
  if (!m) return null;
  const adj = WOOD_SPECIES[m[1]];
  const kind = WOOD_KINDS[m[2]];
  if (!adj || !kind) return null;
  return `${adj[kind[0]]} ${kind[1]}`;
}

/** Достаёт JSON из ответа модели (в т.ч. из ```json блока) и парсит без падений. */
function parseJsonLoose(text) {
  if (text == null) return null;
  if (typeof text === 'object') return text;
  let s = String(text).trim();
  if (!s) return null;
  s = s.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  try {
    return JSON.parse(s);
  } catch (_) {
    /* пробуем вытащить фрагмент */
  }
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const candidate = s.slice(start, end + 1);
    try {
      return JSON.parse(candidate);
    } catch (_) {
      try {
        return JSON.parse(candidate.replace(/,\s*([}\]])/g, '$1'));
      } catch (_) {
        return null;
      }
    }
  }
  return null;
}

function errorMessage(error) {
  if (!error) return 'неизвестная ошибка';
  const text = error.message || String(error);
  if (text && text !== '[object Object]') return truncate(text, 300);
  if (error.name) return truncate(String(error.name), 300);
  if (error.code) return truncate(String(error.code), 300);
  return 'ошибка без описания';
}

function formatDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `${m} мин ${s} с` : `${s} с`;
}

module.exports = {
  CancelledError,
  CancelToken,
  Mutex,
  sleep,
  withTimeout,
  clamp,
  toInt,
  toNumber,
  truncate,
  sanitizeChat,
  normalizeName,
  resolveItemName,
  resolveBlockName,
  ruLabel,
  woodLabel,
  toolLabel,
  parseJsonLoose,
  errorMessage,
  formatDuration,
};
