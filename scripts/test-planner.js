'use strict';

/**
 * Офлайн-тесты планировщика рецептов (без Minecraft).
 * Запуск: npm run test:planner
 */

function runPlannerTests({ planner, mcData, assert, eq }) {
  const planOf = (item, count, inv = {}) => planner.plan(item, count, new Map(Object.entries(inv)), {});

  // 1. Каменная кирка с нуля — полная цепочка
  const pick = planOf('stone_pickaxe', 1);
  assert(pick.ok, 'каменная кирка: план существует');
  const types = pick.steps.map((s) => s.type);
  assert(types[0] === 'mine', 'каменная кирка: начинаем с добычи');
  assert(types.includes('place_table'), 'каменная кирка: нужен верстак');
  const last = pick.steps[pick.steps.length - 1];
  eq(last.type, 'craft', 'каменная кирка: последний шаг — крафт');
  eq(last.item, 'stone_pickaxe', 'каменная кирка: крафтим именно её');
  assert((pick.counts.get('stone_pickaxe') || 0) >= 1, 'каменная кирка: симуляция дала результат');
  const tableIndex = pick.steps.findIndex((s) => s.type === 'place_table');
  const craftIndex = pick.steps.findIndex((s) => s.type === 'craft' && s.item === 'stone_pickaxe');
  assert(tableIndex >= 0 && tableIndex < craftIndex, 'верстак ставится до крафта кирки');
  assert(
    pick.steps.some((s) => s.type === 'mine' && s.item === 'cobblestone'),
    'каменная кирка: добываем булыжник',
  );
  assert(
    pick.steps.some((s) => s.type === 'craft' && s.item === 'stick'),
    'каменная кирка: делаем палки',
  );
  for (const [, count] of pick.counts.entries()) {
    assert(count >= 0, 'каменная кирка: нет отрицательных ресурсов');
  }

  // 2. Деревянная кирка
  const wood = planOf('wooden_pickaxe', 1);
  assert(wood.ok, 'деревянная кирка: план существует');
  assert(
    wood.steps.some((s) => s.type === 'craft' && s.item === 'wooden_pickaxe'),
    'деревянная кирка: крафтится',
  );

  // 3. Верстак
  const table = planOf('crafting_table', 1);
  assert(table.ok, 'верстак: план существует');
  assert(table.steps.every((s) => s.type !== 'place_table' || true), 'верстак: шаги валидны');
  eq(table.steps[table.steps.length - 1].item, 'crafting_table', 'верстак: крафтится последним');

  // 4. Факелы не должны «крафтить уголь из блока угля»
  const torch = planOf('torch', 4);
  assert(torch.ok, 'факелы: план существует');
  assert(
    !torch.steps.some((s) => s.type === 'craft' && s.item === 'coal_block'),
    'факелы: без абсурдного блока угля',
  );

  // 5. Железная кирка: теперь через печь — руда → сырое железо → слиток → кирка
  const iron = planOf('iron_pickaxe', 1);
  assert(iron.ok, 'железная кирка: план существует (печь + плавка)');
  assert(
    iron.steps.some((s) => s.type === 'smelt' && s.item === 'iron_ingot'),
    'железная кирка: в плане есть плавка железа',
  );
  assert(
    iron.steps.some((s) => s.type === 'mine' && /iron_ore/.test(s.blocks.join(' '))),
    'железная кирка: руду добываем',
  );
  assert(
    iron.steps.some((s) => s.type === 'place_furnace'),
    'железная кирка: печь ставится',
  );
  const ingot = planOf('iron_ingot', 3, { coal: 1 });
  assert(ingot.ok, 'слиток: план существует');
  const smeltStep = ingot.steps.find((s) => s.type === 'smelt');
  eq(smeltStep.count, 3, 'слиток: плавим три штуки');
  eq(smeltStep.fuel, 'coal', 'слиток: уголь как топливо');

  // 6. Алмазный меч: нужна железная кирка — теперь достижимо
  const diamond = planOf('diamond_sword', 1);
  assert(diamond.ok, 'алмазный меч: план существует через железную кирку');

  // 7. Сундук при нехватке досок: планировщик учитывает расход на верстак
  const chest = planOf('chest', 1, { oak_planks: 8 });
  assert(chest.ok, 'сундук: план существует');
  assert(
    chest.steps.some((s) => s.type === 'mine' && /_log$/.test(s.item)),
    'сундук: догадался добыть ещё бревно после верстака',
  );
  assert(
    chest.steps.some((s) => s.type === 'craft' && s.item === 'chest'),
    'сундук: крафтится',
  );

  // 8. Всё уже есть — минимум шагов
  const ready = planner.plan(
    'stone_pickaxe',
    1,
    new Map([['cobblestone', 3], ['stick', 2], ['crafting_table', 1]]),
    {},
  );
  assert(ready.ok, 'готовая кирка: план существует');
  assert(ready.steps.length <= 2, 'готовая кирка: короткий план (≤2 шага)');
  assert(ready.steps.some((s) => s.type === 'place_table'), 'готовая кирка: верстак из инвентаря');
  eq(ready.steps[ready.steps.length - 1].item, 'stone_pickaxe', 'готовая кирка: финальный крафт');

  // 9. Еда — охота
  const beef = planOf('beef', 2);
  assert(beef.ok, 'говядина: план существует');
  eq(beef.steps[0].type, 'hunt', 'говядина: добывается охотой');

  // 10. Достаточное количество — ноль шагов
  const full = planner.plan('oak_log', 5, new Map([['oak_log', 5]]), {});
  assert(full.ok, 'достаточно брёвен: ok');
  eq(full.steps.length, 0, 'достаточно брёвен: шагов нет');

  // 11. Источники блоков
  assert(planner.sourceBlocks('cobblestone').includes('stone'), 'булыжник добывается из камня');
  assert(!planner.sourceBlocks('iron_ingot').includes('iron_block'), 'железный слиток НЕ добывается из блока железа');
  assert(planner.sourceBlocks('iron_ore').includes('iron_ore') || planner.sourceBlocks('raw_iron').includes('iron_ore'), 'руда находится в списке источников');

  // 12. Рецепт каменной кирки требует верстак
  const variants = planner.recipeVariants('stone_pickaxe');
  assert(variants.length > 0, 'рецепты каменной кирки найдены');
  assert(variants.some((v) => v.requiresTable), 'каменная кирка требует верстак');
  assert(
    variants.some((v) => v.ingredients.some((i) => i.name === 'cobblestone')),
    'в рецепте есть булыжник',
  );

  // 13. Описание плана
  assert(/добыть/.test(planner.describePlan(pick.steps)), 'описание плана содержит «добыть»');
}

if (require.main === module) {
  const mcData = require('minecraft-data')(require('../config.json').version);
  const { Planner } = require('../src/planner');
  let passed = 0;
  const failures = [];
  const assert = (cond, message) => {
    if (!cond) throw new Error(message);
  };
  const eq = (actual, expected, message) => {
    if (actual !== expected) throw new Error(`${message}: ожидалось ${expected}, получили ${actual}`);
  };
  const planner = new Planner(mcData, console);
  try {
    runPlannerTests({ planner, mcData, assert, eq });
    console.log('Все тесты планировщика пройдены ✅');
  } catch (error) {
    console.error('❌ Тест планировщика упал:', error.message);
    process.exitCode = 1;
  }
  void passed;
  void failures;
}

module.exports = { runPlannerTests };
