'use strict';

const { ruLabel } = require('./utils');

/**
 * Planner — детерминированный планировщик добычи и крафта.
 *
 * Нейросеть не выдумывает рецепты: все цепочки строятся по данным minecraft-data для выбранной версии.
 * Планировщик возвращает последовательность шагов:
 *   { type:'mine', item, count, blocks:[...] }   — добыть блоки
 *   { type:'craft', item, count, times, requiresTable, ingredients:[...] }
 *   { type:'place_table' }                        — поставить/найти верстак
 *   { type:'hunt', item, count }                  — добыть еду охотой
 */

const MAX_DEPTH_DEFAULT = 11;
const MAX_STEPS_DEFAULT = 140;

// Предметы, которые нельзя получить простой добычей блока (шанс/фермерство/плавка/мобы).
const NOT_DIRECTLY_GATHERABLE = new Set([
  'stone',
  'flint',
  'charcoal',
  'iron_ingot',
  'gold_ingot',
  'copper_ingot',
  'netherite_ingot',
  'wheat',
  'sugar',
  'paper',
  'string',
  'bone',
  'gunpowder',
  'rotten_flesh',
  'spider_eye',
  'egg',
  'honeycomb',
  'honey_bottle',
  'milk_bucket',
  'slime_ball',
  'magma_cream',
  'blaze_rod',
  'ender_pearl',
  'ghast_tear',
  'experience_bottle',
]);

// Спец-соответствия «предмет → блоки, из которых он падает».
const SOURCE_BLOCKS = {
  cobblestone: ['stone', 'cobblestone'],
  coal: ['coal_ore', 'deepslate_coal_ore'],
  diamond: ['diamond_ore', 'deepslate_diamond_ore'],
  emerald: ['emerald_ore', 'deepslate_emerald_ore'],
  redstone: ['redstone_ore', 'deepslate_redstone_ore'],
  lapis_lazuli: ['lapis_ore', 'deepslate_lapis_ore'],
  raw_iron: ['iron_ore', 'deepslate_iron_ore'],
  raw_copper: ['copper_ore', 'deepslate_copper_ore'],
  raw_gold: ['gold_ore', 'deepslate_gold_ore'],
  quartz: ['nether_quartz_ore'],
  clay_ball: ['clay'],
  snowball: ['snow', 'snow_block'],
  obsidian: ['obsidian'],
  netherrack: ['netherrack'],
  glowstone_dust: ['glowstone'],
};

// Что плавится в печи: результат → что кладём в печь.
// В 1.21 руда падает не слитком, а «сырьём» (raw_iron и т.п.), поэтому плавим именно его.
const SMELT_RECIPES = {
  iron_ingot: { input: 'raw_iron' },
  gold_ingot: { input: 'raw_gold' },
  copper_ingot: { input: 'raw_copper' },
  charcoal: { input: 'oak_log', family: 'logs' },
  glass: { input: 'sand' },
  stone: { input: 'cobblestone' },
  brick: { input: 'clay_ball' },
  smooth_stone: { input: 'stone' },
  cooked_porkchop: { input: 'porkchop' },
  cooked_beef: { input: 'beef' },
  steak: { input: 'beef' },
  cooked_chicken: { input: 'chicken' },
  cooked_mutton: { input: 'mutton' },
  cooked_rabbit: { input: 'rabbit' },
  cooked_cod: { input: 'cod' },
  cooked_salmon: { input: 'salmon' },
  baked_potato: { input: 'potato' },
  dried_kelp: { input: 'kelp' },
};

// Топливо: сколько предметов плавит одна штука (с запасом в меньшую сторону).
const FUELS = [
  { name: 'coal', capacity: 8 },
  { name: 'charcoal', capacity: 8 },
  { name: 'coal_block', capacity: 72 },
  { name: 'oak_planks', capacity: 1, family: 'planks' },
  { name: 'oak_log', capacity: 1, family: 'logs' },
  { name: 'stick', capacity: 1 },
];

// Мясо/шерсть/перья добываются охотой.
const ANIMAL_PRODUCTS = {
  beef: ['cow'],
  leather: ['cow'],
  porkchop: ['pig'],
  chicken: ['chicken'],
  feather: ['chicken'],
  mutton: ['sheep'],
  white_wool: ['sheep'],
  rabbit: ['rabbit'],
  rabbit_hide: ['rabbit'],
};

// Предметы, которые реально встречаются в природе и добываются ломанием блоков.
// Это защищает от «добычи» крафтовых блоков (например, блока железа или верстака).
const NATURAL_ITEMS = new Set([
  'cobblestone',
  'coal',
  'diamond',
  'emerald',
  'redstone',
  'lapis_lazuli',
  'quartz',
  'raw_iron',
  'raw_copper',
  'raw_gold',
  'obsidian',
  'dirt',
  'sand',
  'gravel',
  'clay_ball',
  'snowball',
  'netherrack',
  'soul_sand',
  'soul_soil',
  'glowstone_dust',
  'ice',
  'packed_ice',
  'blue_ice',
  'podzol',
  'mycelium',
  'moss_block',
  'cactus',
  'sugar_cane',
  'bamboo',
  'kelp',
  'sea_pickle',
  'pumpkin',
  'melon_slice',
  'brown_mushroom',
  'red_mushroom',
  'amethyst_shard',
  'tuff',
  'calcite',
  'dripstone_block',
]);

// Блоки, которые не должны считаться источником предмета (шанс дропа / требуют роста).
const BAD_SOURCE_BLOCK = /(_leaves$|_vine$|_stem$|^vine$|^cave_vines|^wheat$|^carrots$|^potatoes$|^beetroots$|^sugar_cane$|^bamboo$|^cocoa$|^melon_stem$|^pumpkin_stem$|^sweet_berry_bush$|^kelp|^sea_pickle$|^torchflower|^pitcher_plant|^big_dripleaf|^small_dripleaf|^chorus_flower$|^spore_blossom$)/;

const TOOL_TIER = { wooden: 1, stone: 2, golden: 2, iron: 3, diamond: 4, netherite: 5 };

// Порядок предпочтения пород дерева: дуб есть почти везде, поэтому он первый.
const WOOD_ORDER = [
  'oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove',
  'cherry', 'pale_oak', 'bamboo', 'crimson', 'warped',
];

/**
 * Семейства взаимозаменяемых предметов.
 * В Minecraft 1.21 рецепты берут «любые доски»/«любые брёвна» через теги, а minecraft-data
 * разворачивает их в отдельные рецепты по породе. Без подстановки планировщик может
 * потребовать, например, вишнёвые доски, когда вокруг дуб.
 */
const ITEM_FAMILIES = {
  planks: WOOD_ORDER.map((w) => `${w}_planks`),
  logs: WOOD_ORDER.flatMap((w) => {
    if (w === 'bamboo') return ['bamboo_block'];
    if (w === 'crimson' || w === 'warped') return [`${w}_stem`, `${w}_hyphae`];
    return [`${w}_log`, `${w}_wood`];
  }),
};


class Planner {
  constructor(mcData, logger) {
    this.mc = mcData;
    this.logger = logger;
    const recipeApi = require('prismarine-recipe')(mcData);
    this.Recipe = recipeApi.Recipe;
    this._variantCache = new Map();
    this._reverseDrops = null;
    // Какая порода дерева есть в этом мире. Дуб — только по умолчанию:
    // в берёзовой роще бот не должен искать дуб и стоять с пустыми руками.
    this.wood = 'oak';
  }

  /** Запомнить породу дерева, которая реально есть рядом. */
  setWood(wood) {
    const name = String(wood || '').toLowerCase();
    if (!WOOD_ORDER.includes(name)) return this.wood;
    this.wood = name;
    return this.wood;
  }

  /** Дубовые брёвна/доски → выбранная порода (остальное не трогаем). */
  withWood(itemName) {
    const wood = this.wood;
    if (!wood || wood === 'oak') return itemName;
    if (itemName === 'oak_log' || itemName === 'oak_wood') return `${wood}_log`;
    if (itemName === 'oak_planks') return `${wood}_planks`;
    return itemName;
  }

  itemId(name) {
    return this.mc.itemsByName[name]?.id ?? null;
  }

  blockId(name) {
    return this.mc.blocksByName[name]?.id ?? null;
  }

  /** Семейство взаимозаменяемых предметов: 'planks' | 'logs' | null. */
  familyOf(itemName) {
    if (!this.mc.itemsByName[itemName]) return null;
    if (/_planks$/.test(itemName)) return 'planks';
    if (/(_log|_wood|_stem|_hyphae)$/.test(itemName) || itemName === 'bamboo_block') return 'logs';
    return null;
  }

  /** Все предметы семейства, которые существуют в этой версии игры. */
  familyItems(family) {
    if (!this._familyCache) this._familyCache = new Map();
    if (this._familyCache.has(family)) return this._familyCache.get(family);
    const list = (ITEM_FAMILIES[family] || []).filter((name) => this.mc.itemsByName[name]);
    this._familyCache.set(family, list);
    return list;
  }

  /** Кандидаты на роль предмета: сначала то, что уже лежит в рюкзаке, затем по предпочтению породы. */
  familyCandidates(itemName, counts) {
    const family = this.familyOf(itemName);
    if (!family) return [itemName];
    const items = this.familyItems(family);
    if (items.length === 0) return [itemName];
    const pref = (name) => {
      const wood = name.replace(/_(planks|log|wood|stem|hyphae)$/, '').replace(/_block$/, '');
      const idx = WOOD_ORDER.indexOf(wood);
      return idx === -1 ? 99 : idx;
    };
    const sorted = [...new Set([itemName, ...items])].sort((a, b) => {
      const ca = (counts && counts.get(a)) || 0;
      const cb = (counts && counts.get(b)) || 0;
      if ((ca > 0) !== (cb > 0)) return ca > 0 ? -1 : 1;
      if (ca !== cb) return cb - ca;
      return pref(a) - pref(b);
    });
    return sorted;
  }

  /** Все варианты рецептов предмета (по данным minecraft-data), с ингредиентами и признаком верстака. */
  recipeVariants(itemName) {
    if (this._variantCache.has(itemName)) return this._variantCache.get(itemName);
    const item = this.mc.itemsByName[itemName];
    if (!item) {
      this._variantCache.set(itemName, []);
      return [];
    }
    let raw = [];
    try {
      raw = this.Recipe.find(item.id) || [];
    } catch (error) {
      this.logger?.warn('Рецепты %s недоступны: %s', itemName, error.message);
      raw = [];
    }
    const seen = new Set();
    const variants = [];
    for (const recipe of raw) {
      const ingredients = [];
      for (const d of recipe.delta || []) {
        if (d.count < 0) {
          const name = this.mc.items[d.id]?.name;
          if (!name) continue;
          const existing = ingredients.find((i) => i.name === name);
          if (existing) existing.count += -d.count;
          else ingredients.push({ name, id: d.id, count: -d.count });
        }
      }
      const resultCount = recipe.result?.count || 1;
      if (ingredients.length === 0 || resultCount <= 0) continue;
      const key = `${ingredients
        .map((i) => `${i.name}x${i.count}`)
        .sort()
        .join('+')}|${recipe.requiresTable ? 'T' : 'H'}`;
      if (seen.has(key)) continue;
      seen.add(key);
      variants.push({
        item: itemName,
        key,
        requiresTable: !!recipe.requiresTable,
        resultCount,
        ingredients,
        raw: recipe,
      });
    }
    this._variantCache.set(itemName, variants);
    return variants;
  }

  /** Карта «блок → какие предметы он роняет» для обратного поиска источников. */
  _reverseDropMap() {
    if (this._reverseDrops) return this._reverseDrops;
    const map = new Map();
    for (const block of Object.values(this.mc.blocksByName)) {
      if (!block || !Array.isArray(block.drops) || block.drops.length === 0) continue;
      if (BAD_SOURCE_BLOCK.test(block.name)) continue;
      for (const dropId of block.drops) {
        const dropName = this.mc.items[dropId]?.name;
        if (!dropName) continue;
        if (!map.has(dropName)) map.set(dropName, []);
        map.get(dropName).push(block.name);
      }
    }
    this._reverseDrops = map;
    return map;
  }

  /** Предметы, которые падают из блока (первым — одноимённый, если есть). */
  itemsFromBlock(blockName) {
    const out = [];
    for (const [itemName, blocks] of this._reverseDropMap()) {
      if (blocks.includes(blockName)) out.push(itemName);
    }
    return out.sort((a, b) => (b === blockName ? 1 : 0) - (a === blockName ? 1 : 0));
  }

  /** Блоки, из которых можно добыть предмет. */
  sourceBlocks(itemName) {
    if (NOT_DIRECTLY_GATHERABLE.has(itemName)) return [];
    const custom = SOURCE_BLOCKS[itemName];
    if (custom) return custom.filter((b) => this.mc.blocksByName[b]);

    const block = this.mc.blocksByName[itemName];
    if (block && Array.isArray(block.drops) && block.drops.includes(block.id)) return [itemName];

    const reverse = this._reverseDropMap().get(itemName);
    if (reverse && reverse.length > 0) {
      // предпочитаем блок с таким же именем, иначе первый доступный
      const same = reverse.find((b) => b === itemName);
      return same ? [same] : reverse.slice(0, 3);
    }
    return [];
  }

  animalsForProduct(itemName) {
    return ANIMAL_PRODUCTS[itemName] || null;
  }

  /** Встречается ли предмет в природе как ресурс (брёвна, руда, камень, земля...). */
  isNatural(itemName) {
    return NATURAL_ITEMS.has(itemName) || /_(log|stem)$/.test(itemName);
  }

  _sortVariants(itemName, counts) {
    return this.recipeVariants(itemName)
      .map((v) => ({
        v,
        missing: v.ingredients.filter((i) => (counts.get(i.name) || 0) < i.count).length,
        table: v.requiresTable ? 1 : 0,
        ingredientCount: v.ingredients.length,
        // меньшее значение = более «ходовая» порода дерева (дуб впереди вишни)
        pref: Math.min(...v.ingredients.map((i) => {
          const wood = i.name.replace(/_(planks|log|wood|stem|hyphae)$/, '');
          const idx = WOOD_ORDER.indexOf(wood);
          return idx === -1 ? 50 : idx;
        })),
      }))
      .sort(
        (a, b) =>
          a.table - b.table ||
          a.missing - b.missing ||
          a.pref - b.pref ||
          a.ingredientCount - b.ingredientCount,
      )
      .map((x) => x.v);
  }

  /**
   * Публичный вход планирования.
   * @param {string} itemName английский id предмета
   * @param {number} need сколько нужно иметь в инвентаре
   * @param {Map<string,number>|Object} counts текущее содержимое инвентаря
   * @param {object} options allowMining, allowHunt, tableAvailable, maxDepth, maxSteps
   */
  plan(itemName, need, counts, options = {}) {
    const opts = {
      allowMining: true,
      allowHunt: true,
      tableAvailable: false,
      maxDepth: MAX_DEPTH_DEFAULT,
      maxSteps: MAX_STEPS_DEFAULT,
      ...options,
    };
    const goal = Math.max(1, Math.ceil(Number(need) || 1));
    if (!this.mc.itemsByName[itemName]) {
      return { ok: false, error: `Неизвестный предмет: ${itemName}` };
    }
    const countsMap = counts instanceof Map ? new Map(counts) : new Map(Object.entries(counts || {}));
    const budget = { calls: 600 };
    let result = null;
    try {
      result = this._plan(itemName, goal, countsMap, opts, 0, [], budget);
    } catch (error) {
      this.logger?.warn('Ошибка планирования %s: %s', itemName, error.message);
    }
    if (!result) {
      const hint = this.mc.itemsByName[itemName] ? this._failureHint(itemName) : null;
      return {
        ok: false,
        error: `Не знаю, как получить «${ruLabel(itemName)}» — нужно ${goal} шт.`,
        hint,
      };
    }
    if (result.steps.length > opts.maxSteps) {
      return {
        ok: false,
        error: `Слишком длинная цепочка для «${ruLabel(itemName)}» (${result.steps.length} шагов)`,
        hint: 'попроси сделать поменьше или разбей задачу',
      };
    }
    return { ok: true, steps: result.steps, counts: result.counts, goal };
  }

  _failureHint(itemName) {
    const item = this.mc.itemsByName[itemName];
    if (!item) return null;
    if (/^netherite_/.test(itemName)) {
      return 'незерит требует древних обломков из Нижнего мира — туда я пока не хожу';
    }
    if (/^(diamond|emerald|redstone|lapis_lazuli|obsidian|quartz)/.test(itemName)) {
      return 'нужна руда в глубине и подходящая кирка; попробуй сначала сделать каменную или железную кирку';
    }
    return 'попробуй другое количество или проверь, существует ли такой рецепт';
  }

  _plan(itemName, need, counts, opts, depth, stack, budget) {
    if (budget.calls <= 0) return null;
    budget.calls -= 1;
    if (depth > opts.maxDepth) return null;

    // «Дубовое» в плане значит «дерево, которое здесь растёт».
    itemName = this.withWood(itemName);

    const have = counts.get(itemName) || 0;
    if (have >= need) return { steps: [], counts };

    const deficit = need - have;
    const stackKeys = new Set(stack.map((v) => v.key));

    // Природные ресурсы выгоднее добыть, чем «крафтить» обратными рецептами (уголь из блока и т.п.).
    if (opts.allowMining && this.isNatural(itemName) && this._gatherable(itemName, counts, opts, depth, stack, budget)) {
      const sim = new Map(counts);
      sim.set(itemName, have + deficit);
      return {
        steps: [{ type: 'mine', item: itemName, count: deficit, blocks: this.sourceBlocks(itemName) }],
        counts: sim,
      };
    }

    // Плавка в печи (слитки, стекло, камень, жареное мясо, уголь-древесный).
    const smelt = opts.allowSmelt === false ? null : this.smeltRecipe(itemName);
    if (smelt && !stackKeys.has(`smelt:${itemName}`)) {
      const planned = this._planSmelt(itemName, deficit, smelt, counts, opts, depth, [...stack, { key: `smelt:${itemName}` }], budget);
      if (planned) return planned;
    }

    const variants = this._sortVariants(itemName, counts);

    for (const variant of variants) {
      if (stackKeys.has(variant.key)) continue; // защита от бесконечной рекурсии
      let sim = new Map(counts);
      const steps = [];
      let localOpts = opts;
      let ok = true;
      const times = Math.max(1, Math.ceil(deficit / variant.resultCount));

      if (variant.requiresTable && !localOpts.tableAvailable) {
        if ((sim.get('crafting_table') || 0) < 1) {
          const tablePlan = this._plan('crafting_table', 1, sim, localOpts, depth + 1, [...stack, variant], budget);
          if (!tablePlan) ok = false;
          else {
            sim = tablePlan.counts;
            steps.push(...tablePlan.steps);
          }
        }
        if (ok) {
          steps.push({ type: 'place_table' });
          // стол ставится из инвентаря (минус один предмет) и остаётся в мире
          if ((sim.get('crafting_table') || 0) > 0) {
            sim.set('crafting_table', (sim.get('crafting_table') || 0) - 1);
          }
          localOpts = { ...localOpts, tableAvailable: true };
        }
      }

      if (ok) {
        for (const ingredient of variant.ingredients) {
          const needCount = ingredient.count * times;
          const candidates = this.familyCandidates(ingredient.name, sim);
          let sub = null;
          let chosen = ingredient.name;
          for (const candidate of candidates) {
            const attempt = this._plan(candidate, needCount, new Map(sim), localOpts, depth + 1, [...stack, variant], budget);
            if (attempt) {
              sub = attempt;
              chosen = candidate;
              break;
            }
          }
          if (!sub) {
            ok = false;
            break;
          }
          sim = sub.counts;
          steps.push(...sub.steps);
          // ингредиенты расходуются при крафте (с учётом подстановки породы дерева)
          sim.set(chosen, Math.max(0, (sim.get(chosen) || 0) - needCount));
        }
      }
      if (!ok) continue;

      sim.set(itemName, (sim.get(itemName) || 0) + variant.resultCount * times);
      steps.push({
        type: 'craft',
        item: itemName,
        count: deficit,
        times,
        requiresTable: variant.requiresTable,
        resultCount: variant.resultCount,
        ingredients: variant.ingredients,
        variantKey: variant.key,
      });
      if (steps.length > opts.maxSteps * 2) return null;
      return { steps, counts: sim };
    }

    // Природные ресурсы уже обработаны выше. Осталась охота (мясо, шерсть, перья).
    if (opts.allowHunt) {
      const animals = this.animalsForProduct(itemName);
      if (animals && animals.length > 0) {
        const sim = new Map(counts);
        sim.set(itemName, have + deficit);
        return { steps: [{ type: 'hunt', item: itemName, count: deficit, animals }], counts: sim };
      }
    }
    return null;
  }

  /** Что и во что плавится (null, если предмет не плавится). */
  smeltRecipe(itemName) {
    const recipe = SMELT_RECIPES[itemName];
    if (!recipe) return null;
    if (!this.mc.itemsByName[recipe.input]) return null;
    // печь и топливо должны существовать в этой версии
    if (!this.mc.itemsByName.furnace) return null;
    return recipe;
  }

  /** Все предметы, которые можно получить плавкой. */
  smeltableItems() {
    return Object.keys(SMELT_RECIPES).filter((name) => this.smeltRecipe(name));
  }

  /** План плавки: вход → печь → топливо → плавка. */
  _planSmelt(itemName, deficit, smelt, counts, opts, depth, stack, budget) {
    const inputPlan = this._plan(smelt.input, deficit, new Map(counts), opts, depth + 1, stack, budget);
    if (!inputPlan) return null;
    let sim = inputPlan.counts;
    const steps = [...inputPlan.steps];
    sim.set(smelt.input, Math.max(0, (sim.get(smelt.input) || 0) - deficit));

    // печь: своя в инвентаре или крафт (8 булыжника + верстак)
    if ((sim.get('furnace') || 0) < 1) {
      const furnacePlan = this._plan('furnace', 1, new Map(sim), opts, depth + 1, stack, budget);
      if (!furnacePlan) return null;
      sim = furnacePlan.counts;
      steps.push(...furnacePlan.steps);
    }
    steps.push({ type: 'place_furnace' });
    if ((sim.get('furnace') || 0) > 0) sim.set('furnace', (sim.get('furnace') || 0) - 1);

    // топливо: первое, которое реально можно достать
    let fuelPlan = null;
    for (const fuel of FUELS) {
      if (!this.mc.itemsByName[fuel.name]) continue;
      const units = Math.max(1, Math.ceil(deficit / fuel.capacity));
      const candidates = fuel.family ? this.familyCandidates(fuel.name, sim) : [fuel.name];
      for (const candidate of candidates.slice(0, 3)) {
        const attempt = this._plan(candidate, units, new Map(sim), opts, depth + 1, stack, budget);
        if (attempt) {
          fuelPlan = { fuel: candidate, units, plan: attempt };
          break;
        }
      }
      if (fuelPlan) break;
    }
    if (!fuelPlan) return null;
    sim = fuelPlan.plan.counts;
    steps.push(...fuelPlan.plan.steps);
    sim.set(fuelPlan.fuel, Math.max(0, (sim.get(fuelPlan.fuel) || 0) - fuelPlan.units));

    steps.push({
      type: 'smelt',
      item: itemName,
      input: smelt.input,
      count: deficit,
      fuel: fuelPlan.fuel,
      fuelCount: fuelPlan.units,
    });
    sim.set(itemName, (sim.get(itemName) || 0) + deficit);
    return { steps, counts: sim };
  }

  _gatherable(itemName, counts, opts, depth, stack, budget) {
    const blocks = this.sourceBlocks(itemName);
    if (blocks.length === 0) return false;
    for (const blockName of blocks) {
      if (this._canHarvest(blockName, counts, opts, depth, stack, budget)) return true;
    }
    return false;
  }

  _canHarvest(blockName, counts, opts, depth, stack, budget) {
    const block = this.mc.blocksByName[blockName];
    if (!block) return false;
    if (!block.harvestTools || Object.keys(block.harvestTools).length === 0) return true;

    const toolNames = Object.keys(block.harvestTools)
      .map((id) => this.mc.items[Number(id)]?.name || this.mc.items[id]?.name)
      .filter(Boolean)
      .sort((a, b) => {
        const tierA = TOOL_TIER[a.split('_')[0]] || 99;
        const tierB = TOOL_TIER[b.split('_')[0]] || 99;
        return tierA - tierB;
      });

    for (const toolName of toolNames) {
      if ((counts.get(toolName) || 0) > 0) return true;
      if (depth >= opts.maxDepth) continue;
      const toolPlan = this._plan(toolName, 1, new Map(counts), opts, depth + 1, stack, budget);
      if (toolPlan) return true;
    }
    return false;
  }

  /** Человекочитаемое описание плана (для логов). */
  describePlan(steps) {
    return steps
      .map((s) => {
        if (s.type === 'mine') return `добыть ${ruLabel(s.item)} ×${s.count}`;
        if (s.type === 'craft') return `скрафтить ${ruLabel(s.item)} ×${s.resultCount * s.times}`;
        if (s.type === 'place_table') return 'поставить верстак';
        if (s.type === 'place_furnace') return 'поставить печь';
        if (s.type === 'smelt') return `плавить ${ruLabel(s.item)} ×${s.count}`;
        if (s.type === 'hunt') return `поохотиться (${ruLabel(s.item)} ×${s.count})`;
        return s.type;
      })
      .join(' → ');
  }
}

module.exports = { Planner, TOOL_TIER, SMELT_RECIPES, FUELS, WOOD_ORDER };
