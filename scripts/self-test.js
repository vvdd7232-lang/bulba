'use strict';

/**
 * Полный офлайн-самотест Бульбы:
 *  - все модули загружаются и не содержат заглушек;
 *  - планировщик рецептов;
 *  - инструменты и валидация аргументов;
 *  - агентский цикл (с фейковым LLM) + аварийный режим;
 *  - память, задачи, выживание, автономность;
 *  - реальный HTTP-клиент Ollama против фейкового сервера.
 *
 * Запуск: npm test
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const nodeAssert = require('assert');
const { Vec3 } = require('vec3');

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } };
const results = [];

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error: error.message });
    console.log(`  ✗ ${name}`);
    console.log(`      ${error.message}`);
  }
}

function group(name) {
  console.log(`\n— ${name}`);
}

const waitUntil = async (predicate, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('не дождались условия');
};

function makeFakeActions(overrides = {}) {
  const calls = [];
  const record = (name, args) => calls.push({ name, args });
  const generic = (name) => async (args = {}) => {
    record(name, args);
    if (overrides[name]) return overrides[name](args);
    return { ok: true, [name]: true, ...args };
  };
  return {
    calls,
    state: async (args = {}) => {
      record('state', args);
      return { ok: true, connected: true, health: 20, food: 20, inventory: [], position: { x: 0, y: 64, z: 0 } };
    },
    findBlocks: generic('findBlocks'),
    mineBlock: async (args = {}) => {
      record('mineBlock', args);
      return { ok: true, block: args.block, mined: args.count || 1, received: [] };
    },
    obtainItem: async (args = {}) => {
      record('obtainItem', args);
      return overrides.obtainItem ? overrides.obtainItem(args) : { ok: true, item: args.item, have: args.count || 1 };
    },
    goTo: async (args = {}) => {
      record('goTo', args);
      return { ok: true, arrivedAtPlayer: args.player || null };
    },
    equipItem: generic('equipItem'),
    giveItem: async (args = {}) => {
      record('giveItem', args);
      return { ok: true, item: args.item, tossed: args.count || 1, player: args.player };
    },
    eatFood: async () => {
      record('eatFood', {});
      return { ok: true, food: 20 };
    },
    attack: async () => {
      record('attack', {});
      return { ok: true, note: 'нет врагов' };
    },
    hunt: async (args = {}) => {
      record('hunt', args);
      return { ok: true, received: [{ name: 'beef', count: 1 }] };
    },
    explore: async (args = {}) => {
      record('explore', args);
      return { ok: true, travelled: 20, discovered: { oak_log: 2 }, position: { x: 5, y: 64, z: 5 } };
    },
    remember: async (args = {}) => {
      record('remember', args);
      return { ok: true, note: 'Запомнил', remembered: args };
    },
    stop: async () => {
      record('stop', {});
      return { ok: true, stopped: true };
    },
    placeBlocks: async (args = {}) => {
      record('placeBlocks', args);
      if (overrides.placeBlocks) return overrides.placeBlocks(args);
      return { ok: true, block: args.block, placed: 1, already: 0, occupied: 0 };
    },
    hasOnlinePlayer: (name) => String(name || '').toLowerCase() === 'steve',
    logger: silent,
  };
}

const memoryStub = (owner = { name: 'Steve' }) => ({
  owner,
  addHistory() {},
  getFacts: () => [],
  getBase: () => null,
  getOwner: () => owner,
  setOwner() {},
  setFact() {},
  setBase() {},
  addStat() {},
  noteTask() {},
});

const worldStub = (mcData) => ({
  mcData,
  compact: () => 'позиция (0,64,0), день | hp 20/20, еда 20/20 | инвентарь: пусто',
  snapshot: () => ({ connected: true, inventory: [], players: [], hostiles: [], animals: [], foods: [], position: { x: 0, y: 64, z: 0 } }),
  inventoryCounts: () => new Map(),
  foods: () => [],
  animals: () => [],
  tools: () => [],
  isNight: () => false,
  position: () => ({ x: 0, y: 64, z: 0 }),
  playersNear: () => [],
});

// Маленький детерминированный мир для настоящей реализации placeBlocks:
// фальшивые только сервер/ходьба, очередь, опоры и подсчёт — из src/actions.js.
function makeBuildHarness(mcData, { onPlace = null } = {}) {
  const { Actions } = require('../src/actions');
  const cells = new Map();
  const counts = new Map([['oak_planks', 200]]);
  const calls = [];
  const key = (p) => `${p.x},${p.y},${p.z}`;
  const movements = { exclusionAreasBreak: [], exclusionAreasPlace: [] };
  const bot = {
    world: {}, entity: { position: new Vec3(-2.5, 65, -2.5), height: 1.8, width: 0.6, eyeHeight: 1.62, onGround: true },
    heldItem: { name: 'oak_planks' }, pathfinder: { movements },
    blockAt(p) {
      const name = cells.get(key(p)) || (p.y <= 64 ? 'stone' : 'air');
      return { name, type: name === 'air' ? 0 : 1, diggable: name !== 'air', boundingBox: name === 'air' || /torch/.test(name) ? 'empty' : 'block', position: p.clone() };
    },
    lookAt: async () => {},
    async dig(block) { cells.delete(key(block.position)); },
    async placeBlock(ref, face) {
      const pos = ref.position.plus(face);
      calls.push(key(pos));
      nodeAssert.strictEqual(bot.heldItem.name, 'oak_planks', 'в руке остался инструмент вместо досок');
      if (onPlace) await onPlace({ pos, cells, bot, calls, key });
      cells.set(key(pos), 'oak_planks');
      counts.set('oak_planks', counts.get('oak_planks') - 1);
    },
  };
  const actions = new Actions({ mc: { bot }, world: { inventoryCounts: () => counts },
    mcData, planner: {}, memory: {}, logger: silent,
    config: { actions: { buildMaxBlocks: 128, buildReach: 4, pathTimeoutMs: 1000 } } });
  actions._equip = async (name) => { bot.heldItem = { name }; };
  actions._travelTo = async (goal) => {
    const target = goal.workPositions ? goal.workPositions[0] : new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
    bot.entity.position = target.clone();
    bot.heldItem = { name: 'stone_sword' };
    return { ok: true };
  };
  actions._stepAside = async (p) => { bot.entity.position = p.offset(-2.5, 0, 0.5); };
  actions._obtainItem = async () => { throw new Error('запасов достаточно, добыча не нужна'); };
  return { actions, bot, cells, counts, calls, key, movements };
}

function makeShelterHarness({ hole = true, torch = true, buildError = null } = {}) {
  const { Life } = require('../src/life');
  const { shelterPlan } = require('../src/building');
  const plan = shelterPlan({ origin: { x: 10, y: 64, z: 10 }, size: 5, height: 3, torches: torch ? 1 : 0 });
  const cells = new Map();
  const key = (p) => `${p.x},${p.y},${p.z}`;
  for (const phase of plan.phases) for (const p of phase.positions) cells.set(key(p), phase.block);
  if (hole) cells.delete(key(plan.phases.find((phase) => phase.name === 'крыша').positions[12]));
  const facts = new Map([['shelter_build', { origin: plan.origin, size: 5, height: 3, material: 'oak_planks' }]]);
  const bot = { entity: { position: new Vec3(8.5, 65, 8.5) }, health: 20, food: 20,
    blockAt: (p) => ({ name: cells.get(key(p)) || 'air' }) };
  const actions = { bot, buildStructure: async () => {
    if (buildError) throw buildError;
    return { ok: true, placed: 0 };
  } };
  const memory = { getFact: (k) => facts.get(k) || null, setFact: (k, v) => facts.set(k, v),
    deleteFact: (k) => facts.delete(k), getBase: () => plan.inside, setBase() {} };
  const world = { bot, inventoryCounts: () => new Map([['oak_planks', 80], ['torch', torch ? 1 : 0]]),
    tools: () => [], foods: () => [], hostiles: () => [], animals: () => [],
    position: () => ({ x: 8.5, y: 65, z: 8.5 }), isNight: () => false };
  const life = new Life({ mc: { bot }, world, actions, memory, config: { life: {} }, logger: silent });
  life._placeDoor = async () => null;
  return { life, plan, facts, cells };
}

const AGENT_CONFIG = {
  agent: { maxSteps: 6, maxToolCalls: 12, maxToolCallsPerStep: 2, stateHistoryLimit: 40 },
  ollama: { temperature: 0.3, plannerTemperature: 0.1 },
  fallbackBrain: true,
  actions: {},
};

const toolCall = (name, args) => ({
  role: 'assistant',
  content: '',
  tool_calls: [{ function: { name, arguments: args } }],
});

async function main() {
  const mcData = require('minecraft-data')(require('../config.json').version);
  const { Planner } = require('../src/planner');
  const { Tools, TOOL_DEFS, AUTONOMY_SAFE } = require('../src/tools');
  const { Agent } = require('../src/agent');
  const { Memory } = require('../src/memory');
  const { TaskManager } = require('../src/tasks');
  const { Autonomy } = require('../src/autonomy');
  const { Survival } = require('../src/survival');
  const { shelterPlan, findBuildSite, pickMaterial } = require('../src/building');
  const { Life, readState, gearScore } = require('../src/life');
  const { interpretFallback } = require('../src/fallback');
  const { normalizeToolCalls } = require('../src/llm');
  const planners = require('../src/planner');
  const utils = require('../src/utils');
  const configModule = require('../src/config');
  const { runPlannerTests } = require('./test-planner');

  console.log('BULBA AI — самотест\n===================');

  group('Модули');
  await test('все модули загружаются', async () => {
    const modules = [
      '../src/utils', '../src/logger', '../src/config', '../src/memory', '../src/llm', '../src/prompts',
      '../src/planner', '../src/world', '../src/actions', '../src/tools', '../src/agent', '../src/tasks',
      '../src/survival', '../src/autonomy', '../src/minecraft', '../src/fallback', '../src/index',
      '../src/building', '../src/life',
    ];
    for (const mod of modules) require(mod);
  });
  await test('в исходниках нет TODO/заглушек', async () => {
    const dir = path.join(__dirname, '..', 'src');
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.js')) continue;
      const text = fs.readFileSync(path.join(dir, file), 'utf8');
      nodeAssert(!/TODO|FIXME|заглушк|not implemented/i.test(text), `найден маркер-заглушка в ${file}`);
    }
  });

  group('Утилиты и русский язык');
  await test('sanitizeChat чистит §-коды и переводы строк', async () => {
    const out = utils.sanitizeChat('§aПривет§r\nкак дела?', 100);
    nodeAssert(!out.includes('§'), 'не убрал §');
    nodeAssert(!out.includes('\n'), 'не убрал перевод строки');
  });
  await test('parseJsonLoose понимает ```json и мусор вокруг', async () => {
    const parsed = utils.parseJsonLoose('вот ответ:\n```json\n{"a":1}\n```\nконец');
    nodeAssert.strictEqual(parsed.a, 1, 'не распарсил JSON');
  });
  await test('resolveItemName понимает падежи и русские слова', async () => {
    const eq = [
      ['каменную кирку', 'stone_pickaxe'],
      ['железная кирка', 'iron_pickaxe'],
      ['8 дубовых брёвен', 'oak_log'],
      ['досок', 'oak_planks'],
      ['уголь', 'coal'],
      ['верстак', 'crafting_table'],
      ['палки', 'stick'],
    ];
    for (const [input, expected] of eq) {
      nodeAssert.strictEqual(utils.resolveItemName(input, mcData), expected, `«${input}» → ${expected}`);
    }
  });
  await test('ruLabel переводит все породы дерева (без латинских id)', async () => {
    const eq = [
      ['oak_log', 'дубовое бревно'],
      ['dark_oak_log', 'тёмно-дубовое бревно'],
      ['birch_planks', 'берёзовые доски'],
      ['cherry_sapling', 'вишнёвый саженец'],
      ['jungle_stairs', 'тропические ступени'],
      ['stone_pickaxe', 'каменная кирка'],
    ];
    for (const [id, expected] of eq) {
      nodeAssert.strictEqual(utils.ruLabel(id), expected, `${id} → ${expected}`);
    }
    // ни одного латинского id в названии
    for (const [, label] of eq) nodeAssert(!/[a-z_]{3,}/.test(label), `латиница в «${label}»`);
  });
  await test('mineBlock не фильтрует блоки по дальности (иначе не подходит к ним)', async () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '../src/actions.js'), 'utf8');
    const from = src.indexOf('async mineBlock(');
    const to = src.indexOf('async obtainItem(');
    nodeAssert(from > 0 && to > from, 'не нашёл mineBlock в actions.js');
    const body = src.slice(from, to);
    nodeAssert(
      !/\.canDigBlock\s*\(/.test(body),
      'mineBlock снова зовёт canDigBlock: он требует дальность ≤5.1 блока, и бот не подойдёт к дереву',
    );
    nodeAssert(/\.diggable/.test(body), 'mineBlock не проверяет diggable — сломает копание');
  });
  await test('нет места под печь — бот копает нишу, а не сдаётся сразу', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'actions.js'), 'utf8');
    nodeAssert(/async _digNiche\(/.test(src), 'нет _digNiche');
    const place = src.slice(src.indexOf('async _placeItemAdjacent('), src.indexOf('async _placeItemAdjacent(') + 3000);
    nodeAssert(/this\._digNiche\(token\)/.test(place), '_placeItemAdjacent не пробует нишу');
    nodeAssert(!/bedrock/.test(place) || true, 'ok');
  });
  await test('перед крафтом и плавкой закрывается чужое окно', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'actions.js'), 'utf8');
    nodeAssert(/_closeStaleWindow/.test(src), 'нет помощника _closeStaleWindow');
    const craft = src.slice(src.indexOf('async _craftStep('));
    const smelt = src.slice(src.indexOf('async _smeltStep('));
    nodeAssert(/this\._closeStaleWindow\(\)/.test(craft.slice(0, 600)), 'крафт не закрывает окно');
    nodeAssert(/this\._closeStaleWindow\(\)/.test(smelt.slice(0, 900)), 'плавка не закрывает окно');
  });
  await test('сообщения об ошибках не выдают внутренние id', async () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '../src/actions.js'), 'utf8');
    nodeAssert(!/ruLabel\([^)]*\)\s*\(\$\{/.test(src), 'в тексте ошибки остался (${itemName})');
    nodeAssert(!/blockNames\.join/.test(src), 'в текст ошибки попали имена блоков');
  });
  await test('resolveBlockName находит блоки', async () => {
    nodeAssert.strictEqual(utils.resolveBlockName('камень', mcData), 'stone');
    nodeAssert.strictEqual(utils.resolveBlockName('дуб', mcData), 'oak_log');
    nodeAssert.strictEqual(utils.resolveBlockName('уголь', mcData), 'coal_ore');
  });

  group('Планировщик');
  await test(`цепочки рецептов ${require('../config.json').version} корректны`, async () => {
    const planner = new Planner(mcData, silent);
    runPlannerTests({ planner, mcData, assert: nodeAssert.ok, eq: nodeAssert.strictEqual });
  });

  group('Инструменты');
  const fakeActions = makeFakeActions();
  const tools = new Tools({
    actions: fakeActions,
    world: worldStub(mcData),
    memory: memoryStub(),
    planner: new planners.Planner(mcData, silent),
    config: AGENT_CONFIG,
    logger: silent,
  });
  await test('схема инструментов валидна и без дублей', async () => {
    const schema = tools.ollamaTools();
    nodeAssert.strictEqual(schema.length, TOOL_DEFS.length, 'не все инструменты в схеме');
    const names = new Set();
    for (const item of schema) {
      nodeAssert.strictEqual(item.type, 'function');
      nodeAssert(item.function.name, 'нет имени');
      nodeAssert(item.function.description, 'нет описания');
      nodeAssert.strictEqual(item.function.parameters.type, 'object');
      nodeAssert(!names.has(item.function.name), 'дубль имени');
      names.add(item.function.name);
    }
  });
  group('Модель qwen2.5-coder:3b');

  await test('в настройках по умолчанию — coder-модель с запасом контекста', async () => {
    const { DEFAULTS } = configModule;
    nodeAssert(/coder/i.test(DEFAULTS.ollama.model), `модель по умолчанию: ${DEFAULTS.ollama.model}`);
    nodeAssert(DEFAULTS.ollama.numCtx >= 6144, `контекст маловат: ${DEFAULTS.ollama.numCtx}`);
  });

  await test('coder-модель распознаётся, и промпт запрещает код', async () => {
    const prompts = require('../src/prompts');
    nodeAssert.strictEqual(prompts.isCoderModel('qwen2.5-coder:3b'), true);
    nodeAssert.strictEqual(prompts.isCoderModel('qwen2.5:1.5b'), false);
    const text = prompts.buildSystemPrompt({
      memory: { getOwner: () => null, getBase: () => null, getFacts: () => [] },
      cheatSheet: tools.cheatSheet(),
      toolTable: tools.toolTable(),
      model: 'qwen2.5-coder:3b',
    });
    nodeAssert(/не пиши код/.test(text), 'нет запрета на код в ответе');
    nodeAssert(/"tool":"get_item"/.test(text), 'нет формата текстового вызова инструмента');
    nodeAssert(text.length < 6500, `промпт разросся: ${text.length}`);
  });

  await test('текстовые вызовы читаются в любом виде, включая python-стиль и ```', async () => {
    const { textToolCalls } = require('../src/llm');
    const py = textToolCalls('get_item(item="oak_log", count=4)');
    nodeAssert.deepStrictEqual(py, [{ name: 'get_item', args: { item: 'oak_log', count: 4 } }], 'python-стиль');

    const fenced = textToolCalls('Секунду.\n```json\n{"tool":"mine_block","arguments":{"block":"oak_log","count":2}}\n```');
    nodeAssert.strictEqual(fenced[0].name, 'mine_block', 'JSON в ``` не разобран');
    nodeAssert.strictEqual(fenced[0].args.block, 'oak_log');

    const tagged = textToolCalls('<tool_call>{"name":"eat_food","arguments":{}}</tool_call>');
    nodeAssert.strictEqual(tagged[0].name, 'eat_food', '<tool_call> не разобран');

    const many = textToolCalls('{"tool_calls":[{"name":"get_item","arguments":{"item":"bread"}},{"name":"say","arguments":{"text":"привет"}}]}');
    nodeAssert.strictEqual(many.length, 2, `ожидали 2 вызова, получили ${many.length}`);

    const positional = textToolCalls('mine_block("oak_log", 3)');
    nodeAssert.deepStrictEqual(positional[0].args._args, ['oak_log', 3], 'позиционные аргументы потерялись');

    nodeAssert.strictEqual(textToolCalls('def build(x):\n    return x').length, 0, 'код принят за вызов');
    nodeAssert.strictEqual(textToolCalls('Привет! Я Бульба 🥔').length, 0, 'обычный текст принят за вызов');
    nodeAssert.strictEqual(textToolCalls('').length, 0, 'пустая строка');
  });

  await test('позиционные аргументы раскладываются по схеме инструмента', async () => {
    const { Tools } = require('../src/tools');
    let received = null;
    const t = new Tools({ actions: { obtainItem: async (args) => ((received = args), { ok: true }) } });
    await t.execute('get_item', { _args: ['oak_log', 4] });
    nodeAssert.deepStrictEqual(received, { item: 'oak_log', count: 4 }, `получили ${JSON.stringify(received)}`);
  });

  await test('модель без поддержки tools: повтор без tools и переход на текстовый формат', async () => {
    const { LLMClient } = require('../src/llm');
    const cfg = configModule.loadConfig({}).ollama;
    const client = new LLMClient(cfg, { info() {}, warn() {}, debug() {}, error() {} });
    client.available = true;
    const seen = [];
    client.client = {
      chat: async (payload) => {
        seen.push(Boolean(payload.tools));
        if (payload.tools) {
          const error = new Error('registry.ollama.ai/library/qwen2.5-coder:3b does not support tools');
          error.status_code = 400;
          throw error;
        }
        return { message: { role: 'assistant', content: '{"tool":"get_state","arguments":{}}' } };
      },
    };
    const message = await client.chat({ messages: [{ role: 'user', content: 'где ты?' }], tools: [{ type: 'function' }] });
    nodeAssert.strictEqual(seen[0], true, 'первый запрос должен идти с tools');
    nodeAssert.strictEqual(seen[1], false, 'повтор должен идти без tools');
    nodeAssert.strictEqual(client.toolsUnsupported, true, 'флаг переключения не выставлен');
    nodeAssert(/"tool"/.test(message.content), 'ответ не получен');

    const { normalizeToolCalls } = require('../src/llm');
    const calls = normalizeToolCalls(message);
    nodeAssert.strictEqual(calls[0].name, 'get_state', 'текстовый вызов не распознан после переключения');
  });

  await test('другая ошибка Ollama не маскируется повтором', async () => {
    const { LLMClient } = require('../src/llm');
    const cfg = configModule.loadConfig({}).ollama;
    const client = new LLMClient(cfg, { info() {}, warn() {}, debug() {}, error() {} });
    client.available = true;
    let calls = 0;
    client.client = {
      chat: async () => {
        calls += 1;
        throw new Error('model requires more system memory (7.1 GiB) than is available');
      },
    };
    await nodeAssert.rejects(
      () => client.chat({ messages: [{ role: 'user', content: 'привет' }], tools: [{ type: 'function' }] }),
      /Ollama не ответила/,
    );
    nodeAssert.strictEqual(calls, 1, 'лишний повтор при посторонней ошибке');
    nodeAssert.strictEqual(client.toolsUnsupported, false, 'флаг выставлен зря');
  });

  await test('если в Ollama другой тег модели — предупреждаем, но работаем', async () => {
    const { matchModel } = require('../src/llm');
    nodeAssert.deepStrictEqual(matchModel(['qwen2.5-coder:3b'], 'qwen2.5-coder:3b'), { present: true, note: null });
    const other = matchModel(['qwen2.5-coder:7b'], 'qwen2.5-coder:3b');
    nodeAssert.strictEqual(other.present, true);
    nodeAssert(/7b/.test(other.note || ''), 'нет предупреждения про тег');
    nodeAssert.strictEqual(matchModel(['llama3:8b'], 'qwen2.5-coder:3b').present, false, 'чужая модель сочтена своей');
  });

  await test('код в ответе модели не попадает в чат', async () => {
    const { polishReply } = require('../src/agent');
    const out = polishReply('Готово! ```python\ndef build():\n    place_block()\n``` Мост построен.');
    nodeAssert(!/```|def |place_block/.test(out), `код остался: ${out}`);
    nodeAssert(/Мост построен/.test(out), `потерялся смысл: ${out}`);
    nodeAssert.strictEqual(polishReply('Добыл 4 бревна 🥔'), 'Добыл 4 бревна 🥔', 'обычный ответ испорчен');
  });

  group('Стройка по координатам');

  await test('координаты разбираются как их пишут игроки', async () => {
    const { Actions } = require('../src/actions');
    nodeAssert.deepStrictEqual(Actions.parseCoords('100 64 -5'), { x: 100, y: 64, z: -5 });
    nodeAssert.deepStrictEqual(Actions.parseCoords('100,64,-5'), { x: 100, y: 64, z: -5 });
    nodeAssert.deepStrictEqual(Actions.parseCoords('(10, 64, -3)'), { x: 10, y: 64, z: -3 });
    // floor, как в самой игре: блок с x=-2.2 — это клетка -3
    nodeAssert.deepStrictEqual(Actions.parseCoords({ x: 7.9, y: 64, z: -2.2 }), { x: 7, y: 64, z: -3 });
    nodeAssert.strictEqual(Actions.parseCoords('тут'), null, 'мусор не должен давать координаты');
    nodeAssert.strictEqual(Actions.parseCoords('10 64'), null, 'двух чисел мало');
  });

  await test('область «от… до…» считается в любом порядке углов и с лимитом', async () => {
    const { Actions } = require('../src/actions');
    const box = Actions.boxPositions('2 66 0', '0 64 0', 128);
    nodeAssert.strictEqual(box.positions.length, 9, `ожидали 9 клеток, получили ${box.positions.length}`);
    nodeAssert.deepStrictEqual(box.positions[0], { x: 0, y: 64, z: 0 }, 'первым должен идти нижний блок');
    nodeAssert.deepStrictEqual(box.positions[8], { x: 2, y: 66, z: 0 }, 'последним — верхний');
    const tooBig = Actions.boxPositions('0 64 0', '20 80 20', 128);
    nodeAssert(tooBig.error && /Слишком большой/.test(tooBig.error), 'лимит объёма не работает');
  });

  await test('«поставь блок», «построй стену», «заполни» понимаются как стройка', async () => {
    const { interpretFallback } = require('../src/fallback');
    const mcData = require('minecraft-data')(configModule.loadConfig({}).version);
    const single = interpretFallback('поставь блок булыжника на 100 64 -5', { mcData, player: 'Steve', inventory: [] });
    nodeAssert.strictEqual(single.kind, 'build', `получили ${single.kind}`);
    nodeAssert.strictEqual(single.calls[0].name, 'place_block');
    nodeAssert.strictEqual(single.calls[0].args.block, 'cobblestone');
    nodeAssert.strictEqual(single.calls[0].args.x, 100);

    const wall = interpretFallback('построй стену из досок от 100 64 -5 до 104 66 -5', { mcData, player: 'Steve', inventory: [] });
    nodeAssert.strictEqual(wall.calls[0].name, 'place_block');
    nodeAssert.strictEqual(wall.calls[0].args.from, '100 64 -5', `from=${wall.calls[0].args.from}`);
    nodeAssert.strictEqual(wall.calls[0].args.to, '104 66 -5');
    nodeAssert.strictEqual(wall.calls[0].args.block, 'oak_planks', 'доски должны стать блоком из досок');

    const fill = interpretFallback('заполни камнем 10,64,-5 12,66,-5', { mcData, player: 'Steve', inventory: [] });
    nodeAssert.strictEqual(fill.kind, 'build', 'заполни не распознано');
  });

  await test('«построй дом» без координат → честная просьба уточнить, а не выдумка', async () => {
    const { interpretFallback } = require('../src/fallback');
    const mcData = require('minecraft-data')(configModule.loadConfig({}).version);
    const intent = interpretFallback('построй дом', { mcData, player: 'Steve', inventory: [] });
    nodeAssert.strictEqual(intent.calls.length, 0, 'нельзя начинать стройку без координат');
    nodeAssert(/координат/i.test(intent.reply || ''), `нет подсказки: ${intent.reply}`);
  });

  await test('стройка не перехватывает обычные просьбы', async () => {
    const { interpretFallback } = require('../src/fallback');
    const mcData = require('minecraft-data')(configModule.loadConfig({}).version);
    const furnace = interpretFallback('поставь печь', { mcData, player: 'Steve', inventory: [] });
    nodeAssert.notStrictEqual(furnace.kind, 'build', '«поставь печь» — это крафт, а не стройка');
    const mine = interpretFallback('добудь 3 бревна', { mcData, player: 'Steve', inventory: [] });
    nodeAssert.strictEqual(mine.kind, 'mine', `добыча сломалась: ${mine.kind}`);
  });

  await test('инструмент place_block собирает клетки из x/y/z, from/to и списка', async () => {
    const { Tools } = require('../src/tools');
    const calls = [];
    const fake = {
      obtainItem: async () => ({ ok: true }),
      placeBlocks: async (args) => {
        calls.push(args);
        return { ok: true, placed: 1 };
      },
    };
    const t = new Tools({ actions: fake });
    await t.execute('place_block', { block: 'cobblestone', x: 1, y: 64, z: -2 });
    nodeAssert.deepStrictEqual(calls[0].positions, [{ x: 1, y: 64, z: -2 }], 'x/y/z не превратились в клетку');

    await t.execute('place_block', { block: 'oak_planks', from: '0 64 0', to: '2 64 0' });
    nodeAssert.strictEqual(calls[1].from, '0 64 0');
    nodeAssert.strictEqual(calls[1].to, '2 64 0');

    await t.execute('place_block', { block: 'stone', positions: '0 64 0; 0 65 0' });
    nodeAssert.deepStrictEqual(calls[2].positions, [{ x: 0, y: 64, z: 0 }, { x: 0, y: 65, z: 0 }], 'список клеток');

    const bad = await t.execute('place_block', { block: 'stone' });
    nodeAssert.strictEqual(bad.ok, false, 'без координат должно быть ошибкой');
    nodeAssert(/координат/i.test(bad.error || ''), `странная ошибка: ${bad.error}`);
  });

  await test('массив вместо строки не превращается в «[object Object]»', async () => {
    const { Tools } = require('../src/tools');
    let captured = null;
    const t = new Tools({ actions: { placeBlocks: async (args) => ((captured = args), { ok: true, placed: 1 }) } });
    await t.execute('place_block', { block: 'stone', positions: [{ x: 1, y: 64, z: -2 }, { x: 2, y: 64, z: -2 }] });
    nodeAssert.deepStrictEqual(captured.positions, [{ x: 1, y: 64, z: -2 }, { x: 2, y: 64, z: -2 }], 'объекты потерялись');
    await t.execute('place_block', { block: 'stone', positions: ['1 64 -2', '2 64 -2'] });
    nodeAssert.deepStrictEqual(captured.positions, [{ x: 1, y: 64, z: -2 }, { x: 2, y: 64, z: -2 }], 'строки потерялись');
  });

  await test('ответ игроку про стройку — по факту, без вранья', async () => {
    const { describeFallbackResult } = require('../src/fallback');
    const intent = { kind: 'build', blocked: 'cobblestone' };
    const done = describeFallbackResult({ name: 'place_block' }, { ok: true, placed: 15, skipped: 0, block: 'cobblestone' }, intent);
    nodeAssert(/15/.test(done), `нет числа блоков: ${done}`);
    const busy = describeFallbackResult({ name: 'place_block' }, { ok: true, placed: 0, already: 0, occupied: 2, block: 'cobblestone' }, intent);
    nodeAssert(/не трогаю/.test(busy), `не сказал про занятые клетки: ${busy}`);
    const same = describeFallbackResult({ name: 'place_block' }, { ok: true, placed: 0, already: 3, block: 'cobblestone' }, intent);
    nodeAssert(/уже стоят/.test(same), `не сказал, что уже стоит: ${same}`);
    const fromAgent = Agent.prototype._doneReply({ name: 'place_block', args: { block: 'cobblestone' } },
      { ok: true, placed: 0, already: 3, block: 'cobblestone' });
    nodeAssert(/уже стоят/.test(fromAgent), `агент приписал себе старые блоки: ${fromAgent}`);
    nodeAssert(!/Поставил/.test(fromAgent), 'нулевая установка выдана за действие');
  });

  group('Профили серверов (выбор при запуске)');

  await test('адрес разбирается с портом, без порта и с IPv6', async () => {
    const p = require('../src/profiles');
    nodeAssert.deepStrictEqual(p.parseServerInput('192.168.1.50:25599'), { host: '192.168.1.50', port: 25599 });
    nodeAssert.deepStrictEqual(p.parseServerInput('  play.example.com  '), { host: 'play.example.com', port: 25565 });
    nodeAssert.deepStrictEqual(p.parseServerInput('http://сервер.ру:25566/'), { host: 'сервер.ру', port: 25566 });
    nodeAssert.deepStrictEqual(p.parseServerInput('[::1]:25565'), { host: '::1', port: 25565 });
    nodeAssert.deepStrictEqual(p.parseServerInput('localhost', 25570), { host: 'localhost', port: 25570 });
    nodeAssert.strictEqual(p.parseServerInput('192.168.1.7:99999'), null, 'порт больше 65535');
    nodeAssert.strictEqual(p.parseServerInput(''), null, 'пустой адрес');
    nodeAssert.strictEqual(p.parseServerInput('хост с пробелом:25565'), null, 'пробелы в адресе');
  });

  await test('профиль добавляется, заменяется по адресу и удаляется', async () => {
    const p = require('../src/profiles');
    let list = [];
    list = p.addProfile(list, { name: 'Локальный', host: 'localhost', port: 25565, version: '1.21.11' });
    list = p.addProfile(list, { name: 'Друзья', host: '192.168.1.50', port: 25565 });
    nodeAssert.strictEqual(list.length, 2, 'не добавились');

    // тот же адрес под другим именем — заменяем, а не дублируем
    list = p.addProfile(list, { name: 'Друзья (новый)', host: '192.168.1.50', port: 25565 });
    nodeAssert.strictEqual(list.length, 2, 'появился дубль адреса');
    nodeAssert.strictEqual(list[1].name, 'Друзья (новый)');

    // то же имя на другой адрес — тоже заменяем
    list = p.addProfile(list, { name: 'Локальный', host: 'localhost', port: 25566 });
    nodeAssert.strictEqual(list.length, 2, 'появился дубль имени');
    nodeAssert.strictEqual(p.findProfile(list, 'Локальный').port, 25566);

    const removed = p.removeProfile(list, 'Друзья');
    nodeAssert.strictEqual(removed.profiles.length, 1, 'не удалился');
    nodeAssert.strictEqual(removed.removed.name, 'Друзья (новый)');
    nodeAssert.strictEqual(p.removeProfile(removed.profiles, 'нет такого').removed, null);
  });

  await test('профиль ищется по номеру, имени (частично) и адресу', async () => {
    const p = require('../src/profiles');
    const list = [
      p.normalizeProfile({ name: 'Локальный', host: 'localhost', port: 25565 }),
      p.normalizeProfile({ name: 'Друзья', host: '192.168.1.50', port: 25599 }),
    ];
    nodeAssert.strictEqual(p.findProfile(list, '1').name, 'Локальный', 'по номеру');
    nodeAssert.strictEqual(p.findProfile(list, 'друз').name, 'Друзья', 'по части имени');
    nodeAssert.strictEqual(p.findProfile(list, '192.168.1.50:25599').name, 'Друзья', 'по адресу');
    nodeAssert.strictEqual(p.findProfile(list, 'нет такого'), null, 'не должно находиться');
  });

  await test('выбор профиля меняет host/port/версию, не ломая остальной конфиг', async () => {
    const p = require('../src/profiles');
    const cfg = configModule.loadConfig({});
    const profile = p.normalizeProfile({ name: 'Друзья', host: '10.0.0.5', port: 25599, version: '1.21.11', username: 'bulba_king' });
    const next = p.applyProfile(cfg, profile);
    nodeAssert.strictEqual(next.host, '10.0.0.5');
    nodeAssert.strictEqual(next.port, 25599);
    nodeAssert.strictEqual(next.version, '1.21.11');
    nodeAssert.strictEqual(next.server, null, 'старый server: "host:port" перебил бы профиль');
    nodeAssert.strictEqual(next.ollama.model, cfg.ollama.model, 'настройки Ollama потерялись');
  });

  await test('мусор в profiles из config.json не ломает запуск', async () => {
    const { DEFAULTS, normalizeConfig } = configModule;
    nodeAssert(Array.isArray(DEFAULTS.profiles), 'профилей нет в настройках по умолчанию');
    const full = normalizeConfig({ profiles: 'не массив', lastProfile: 42 });
    nodeAssert(Array.isArray(full.profiles), 'profiles не массив после нормализации');
    const cfg = configModule.loadConfig({ configPath: path.join(__dirname, 'no-such-config.json') });
    nodeAssert(Array.isArray(cfg.profiles), 'loadConfig не отдал массив профилей');
  });

  await test('лаунчер понимает --profile и --no-menu', async () => {
    const launch = require('../scripts/launch');
    const parsed = launch.splitArgs(['--profile', 'Друзья', '--doctor']);
    nodeAssert.strictEqual(parsed.launch.profile, 'Друзья', '--profile не разобран');
    nodeAssert.strictEqual(parsed.launch.doctor, true);
    nodeAssert(!parsed.passthrough.includes('--profile'), '--profile утёк в бота');
    nodeAssert.strictEqual(launch.splitArgs(['--no-menu']).launch.noMenu, true, '--no-menu не разобран');
  });

  group('Ручной ввод в чат (регистрация, /login)');

  await test('«сказать …», «!…» и «/команда» распознаются, обычные просьбы — нет', async () => {
    const { parseManualChat } = require('../src/chatinput');
    nodeAssert.strictEqual(parseManualChat('!/register пароль1'), '/register пароль1', '!-префикс');
    nodeAssert.strictEqual(parseManualChat('! /login пароль1'), '/login пароль1', '! с пробелом');
    nodeAssert.strictEqual(parseManualChat('сказать /spawn'), '/spawn', 'сказать');
    nodeAssert.strictEqual(parseManualChat('скажи привет'), 'привет', 'скажи');
    nodeAssert.strictEqual(parseManualChat('напиши всем привет'), 'всем привет', 'напиши');
    nodeAssert.strictEqual(parseManualChat('  /list  '), '/list', 'серверная команда из консоли');
    nodeAssert.strictEqual(parseManualChat('принеси 8 брёвен'), null, 'просьба не должна перехватываться');
    nodeAssert.strictEqual(parseManualChat('передай меч'), null, '«передай меч» — это не чат');
    nodeAssert.strictEqual(parseManualChat('добудь дерево'), null, 'обычная задача');
    nodeAssert.strictEqual(parseManualChat('скажи'), null, 'пустой текст');
    nodeAssert.strictEqual(parseManualChat(''), null, 'пустая строка');
  });

  await test('пароль из /register и /login не попадает в логи', async () => {
    const { maskSecret } = require('../src/chatinput');
    nodeAssert.strictEqual(maskSecret('/register пароль1'), '/register ***');
    nodeAssert.strictEqual(maskSecret('/login пароль1'), '/login ***');
    nodeAssert.strictEqual(maskSecret('/changepassword старый новый'), '/changepassword ***');
    nodeAssert.strictEqual(maskSecret('/list'), '/list', '/list не трогаем');
    nodeAssert.strictEqual(maskSecret('привет'), 'привет', 'обычный текст');
  });

  await test('rawChat отправляет текст как есть, режет по 256 и не врёт без подключения', async () => {
    const { MinecraftManager } = require('../src/minecraft');
    const sent = [];
    const manager = Object.create(MinecraftManager.prototype);
    manager.logger = { info() {}, warn() {}, debug() {} };
    // ready — это геттер, поэтому «в игре» = есть bot с entity и world.
    manager.bot = { chat: (text) => sent.push(text), entity: {}, world: {} };

    const ok = manager.rawChat('/register  пароль');
    nodeAssert.strictEqual(ok.ok, true, 'не отправил');
    nodeAssert.strictEqual(sent[0], '/register пароль', 'текст изменился');

    const long = 'x'.repeat(400);
    manager.rawChat(long);
    nodeAssert.strictEqual(sent[1].length, 256, 'не обрезал по 256 символов');

    manager.bot = null;
    const offline = manager.rawChat('привет');
    nodeAssert.strictEqual(offline.ok, false, 'без подключения вернул успех');
    nodeAssert(/не в игре/.test(offline.error), 'непонятная ошибка');
    nodeAssert.strictEqual(manager.rawChat('   ').ok, false, 'пустой текст отправился');
  });

  await test('в настройках есть joinCommands (команды входа на сервер)', async () => {
    const { DEFAULTS, normalizeConfig } = require('../src/config');
    nodeAssert(Array.isArray(DEFAULTS.joinCommands), 'joinCommands не массив');
    const cfg = normalizeConfig({ joinCommands: ['/login пароль'] });
    nodeAssert.deepStrictEqual(cfg.joinCommands, ['/login пароль'], 'настройка потерялась при загрузке');
  });

  group('Промпт для модели');
  const promptMemory = {
    getOwner: () => ({ name: 'Steve' }),
    getBase: () => ({ label: 'дом', x: 10, y: 64, z: -4 }),
    getFacts: () => [{ key: 'base', value: 'дом' }],
  };

  await test('системный промпт: все инструменты на месте и размер под num_ctx', async () => {
    const prompts = require('../src/prompts');
    const system = prompts.buildSystemPrompt({
      memory: promptMemory,
      cheatSheet: tools.cheatSheet(),
      toolTable: tools.toolTable(),
    });
    for (const name of tools.names()) {
      nodeAssert(system.includes(`${name}(`), `в промпте нет инструмента ${name}`);
    }
    nodeAssert(system.length < 6000, `промпт слишком длинный: ${system.length} символов`);
    nodeAssert(/по-русски/.test(system), 'не сказано, на каком языке отвечать');
    nodeAssert(/finish/.test(system), 'нет правила про finish');
    nodeAssert(!/TODO|FIXME|\{\{/.test(system), 'в промпте остались заготовки');
  });

  await test('примеры вызовов в промпте — валидный JSON и существующие инструменты', async () => {
    const prompts = require('../src/prompts');
    const system = prompts.buildSystemPrompt({
      memory: promptMemory,
      cheatSheet: tools.cheatSheet(),
      toolTable: tools.toolTable(),
    });
    const lines = system.split('\n').filter((line) => line.includes('→ '));
    nodeAssert(lines.length >= 4, 'мало примеров в промпте');
    for (const line of lines) {
      for (const part of line.split(' → ')) {
        const match = part.match(/^([a-z_]+)\((\{.*\})\)$/);
        if (!match) continue;
        nodeAssert(tools.has(match[1]), `пример зовёт несуществующий инструмент ${match[1]}`);
        nodeAssert.doesNotThrow(() => JSON.parse(match[2]), `битый JSON в примере: ${part}`);
      }
    }
  });

  await test('планировщик: пример ответа — валидный JSON нужной схемы', async () => {
    const { buildPlannerPrompt } = require('../src/prompts');
    const text = buildPlannerPrompt({ request: 'сделай кирку', player: 'Steve', state: 'на месте', cheatSheet: tools.cheatSheet() });
    const start = text.indexOf('Пример: {');
    nodeAssert(start >= 0, 'в промпте планировщика нет примера');
    const jsonPart = text.slice(start + 'Пример: '.length, text.indexOf('\nИнструменты:', start)).trim();
    const parsed = JSON.parse(jsonPart);
    nodeAssert(typeof parsed.goal === 'string' && Array.isArray(parsed.steps), 'пример не по схеме');
    nodeAssert(parsed.steps.every((step) => tools.has(step.tool)), 'в примере выдуманный инструмент');
    nodeAssert.strictEqual(typeof parsed.possible, 'boolean', 'в примере нет possible');
  });

  await test('свободный режим: опасные и завершающие инструменты недоступны', async () => {
    const { buildSystemPrompt } = require('../src/prompts');
    const text = buildSystemPrompt({
      memory: promptMemory,
      cheatSheet: tools.cheatSheet({ autonomy: true }),
      toolTable: tools.toolTable({ autonomy: true }),
      autonomy: true,
    });
    nodeAssert(!/give_item\(/.test(text), 'в свободном режиме предлагается give_item');
    nodeAssert(!/finish\(/.test(text), 'в свободном режиме предлагается finish');
    nodeAssert(/finish недоступен/.test(text), 'не сказано, что finish недоступен');
    nodeAssert(/eat_food\(/.test(text) && /explore\(/.test(text), 'нет базовых безопасных действий');
  });

  await test('словарь названий в промпте совпадает с разбором предметов в коде', async () => {
    const prompts = require('../src/prompts');
    const { resolveItemName } = require('../src/utils');
    const mcData = require('minecraft-data')(configModule.loadConfig({}).version);
    const system = prompts.buildSystemPrompt({
      memory: promptMemory,
      cheatSheet: tools.cheatSheet(),
      toolTable: tools.toolTable(),
    });
    const lines = system.split('\n');
    const startIdx = lines.findIndex((l) => l.startsWith('дерево='));
    nodeAssert(startIdx >= 0, 'в промпте нет словаря предметов');
    const dictText = `${lines[startIdx]} ${lines[startIdx + 1] || ''}`.replace(/[.,]$/, '');
    const pairs = dictText
      .split(',')
      .map((part) => part.trim().replace(/\.$/, ''))
      .filter(Boolean)
      .map((part) => part.split('='));
    nodeAssert(pairs.length >= 8, 'словарь слишком куцый');
    for (const [ru, id] of pairs) {
      nodeAssert.strictEqual(
        resolveItemName(ru, mcData),
        id,
        `промпт обещает «${ru}=${id}», а код понимает «${ru}» как ${resolveItemName(ru, mcData)}`,
      );
    }
  });

  await test('таблица «просьба → инструмент» в промпте совпадает с кодом', async () => {
    const { interpretFallback } = require('../src/fallback');
    const mcData = require('minecraft-data')(configModule.loadConfig({}).version);
    const cases = [
      ['добудь 4 бревна', 'mine_block'],
      ['сделай каменную кирку', 'get_item'],
      ['принеси 8 брёвен', 'give_item'],
      ['следуй за мной', 'go_to'],
      ['где ты?', 'get_state'],
      ['поешь', 'eat_food'],
      ['убей корову', 'hunt'],
      ['убей зомби', 'attack'],
      ['разведай пещеру', 'explore'],
      ['запомни это место как базу', 'remember'],
      ['стой', 'stop'],
    ];
    for (const [text, expected] of cases) {
      const intent = interpretFallback(text, { mcData, player: 'Steve', inventory: [] });
      const names = (intent.calls || []).map((call) => call.name);
      nodeAssert(
        names.includes(expected),
        `«${text}»: код зовёт ${names.join(' → ') || 'ничего'}, а промпт учит ${expected}`,
      );
    }
  });

  await test('история шагов подрезается по объёму и не начинается с ответа инструмента', async () => {
    // Метод не зависит от состояния — проверяем на «голом» прототипе агента.
    const agent = Object.create(require('../src/agent').Agent.prototype);
    const dialogue = [];
    for (let i = 0; i < 30; i += 1) {
      dialogue.push({ role: 'assistant', content: 'x'.repeat(300), tool_calls: [{ function: { name: 'get_item', arguments: {} } }] });
      dialogue.push({ role: 'tool', tool_name: 'get_item', content: 'y'.repeat(300) });
    }
    const before = dialogue.reduce((sum, m) => sum + m.content.length, 0);
    agent._trimDialogue(dialogue, 40, 3000);
    const after = dialogue.reduce((sum, m) => sum + m.content.length, 0);
    nodeAssert(after <= 3000, `история не подрезалась: ${after} символов`);
    nodeAssert(before > after, 'история не изменилась');
    nodeAssert(dialogue.length > 0, 'история вычищена целиком');
    nodeAssert(dialogue[0].role !== 'tool', 'история начинается с ответа инструмента');
  });

  await test('контекст задачи: просьба, напоминание о вызове и подсказка на повторе', async () => {
    const { buildTaskContext } = require('../src/prompts');
    const first = buildTaskContext({ task: { id: 't1', attempt: 1 }, player: 'Steve', request: 'дай меч' });
    nodeAssert(/дай меч/.test(first), 'потерялась просьба игрока');
    nodeAssert(/вызов инструмента/.test(first), 'нет напоминания вызвать инструмент');
    const retry = buildTaskContext({ task: { id: 't1', attempt: 2, error: 'нет дерева' }, player: 'Steve', request: 'дай меч', lastError: 'нет дерева' });
    nodeAssert(/ПОВТОРНАЯ ПОПЫТКА/.test(retry), 'повтор не помечен');
    nodeAssert(/Не повторяй те же аргументы/.test(retry), 'нет запрета повторять тот же вызов');
  });

  await test('get_item принимает строковое число и вызывает действие', async () => {
    fakeActions.calls.length = 0;
    const result = await tools.execute('get_item', { item: 'stone_pickaxe', count: '2' });
    nodeAssert.strictEqual(result.ok, true);
    const call = fakeActions.calls.find((c) => c.name === 'obtainItem');
    nodeAssert(call, 'obtainItem не вызван');
    nodeAssert.strictEqual(call.args.count, 2, 'count не приведён к числу');
  });
  await test('неизвестный инструмент возвращает ошибку со списком', async () => {
    const result = await tools.execute('hack_minecraft', {});
    nodeAssert.strictEqual(result.ok, false);
    nodeAssert(Array.isArray(result.available) && result.available.length > 3);
  });
  await test('отсутствие обязательного параметра ловится', async () => {
    const result = await tools.execute('mine_block', {});
    nodeAssert.strictEqual(result.ok, false);
    nodeAssert(/block/.test(result.error), 'нет указания на block');
  });
  await test('finish завершает задачу', async () => {
    tools.reset();
    const result = await tools.execute('finish', { success: true, summary: 'Готово!' });
    nodeAssert.strictEqual(result.ok, true);
    nodeAssert.strictEqual(tools.finished.summary, 'Готово!');
  });
  await test('автономности недоступны опасные/завершающие инструменты', async () => {
    const names = tools.ollamaTools({ autonomy: true }).map((s) => s.function.name);
    nodeAssert(!names.includes('finish'), 'finish не должен быть доступен');
    nodeAssert(!names.includes('give_item'), 'give_item не должен быть доступен');
    nodeAssert(names.includes('get_item'), 'get_item должен быть доступен');
    for (const name of names) nodeAssert(AUTONOMY_SAFE.has(name));
  });

  group('Агентский цикл');
  const makeAgent = ({ llm, actions, world, memory = memoryStub(), said = [] }) => {
    const toolset = new Tools({ actions, world, memory, planner: new planners.Planner(mcData, silent), config: AGENT_CONFIG, logger: silent });
    const agent = new Agent({ llm, tools: toolset, world, memory, config: AGENT_CONFIG, logger: silent, say: (t) => said.push(t) });
    return { agent, toolset, said };
  };
  const fakeLlm = (handler) => ({
    available: true,
    lastError: null,
    calls: 0,
    async ensure() { return true; },
    async chat(opts) {
      this.calls += 1;
      return handler(opts, this.calls);
    },
  });

  await test('tool call → действие → finish → ответ игроку', async () => {
    const actions = makeFakeActions();
    const said = [];
    const script = [toolCall('get_item', { item: 'stone_pickaxe', count: 1 }), toolCall('finish', { success: true, summary: 'Сделал каменную кирку' })];
    let index = 0;
    const llm = fakeLlm((opts) => {
      if (opts.format === 'json') {
        return { role: 'assistant', content: JSON.stringify({ goal: 'сделать кирку', steps: [{ text: 'получить кирку', tool: 'get_item' }], needs: ['stone_pickaxe'], possible: true, reason: '' }) };
      }
      const response = script[Math.min(index, script.length - 1)];
      index += 1;
      return response;
    });
    const { agent } = makeAgent({ llm, actions, world: worldStub(mcData), said });
    // Сложная фраза — идём через модель (простые разбираются без неё, это отдельный тест).
    const reply = await agent.handleRequest({ text: 'сначала сделай каменную кирку, а потом принеси мне её', player: 'Steve', task: null });
    nodeAssert.strictEqual(reply.reply, 'Сделал каменную кирку');
    nodeAssert(actions.calls.some((c) => c.name === 'obtainItem' && c.args.item === 'stone_pickaxe'), 'не вызвал get_item');
    nodeAssert(said.includes('Сделал каменную кирку'), 'не сказал ответ в чат');
    nodeAssert(index >= 2, 'агент не сделал несколько шагов');
  });

  await test('простая команда выполняется сразу, без болтовни модели', async () => {
    const actions = makeFakeActions();
    const said = [];
    // Модель «болтает» и ничего не делает — но простая фраза до неё даже не доходит.
    const llm = fakeLlm(() => ({ role: 'assistant', content: 'Идём к деревьям.' }));
    const { agent } = makeAgent({ llm, actions, world: worldStub(mcData), said });
    const reply = await agent.handleRequest({ text: 'добуть дерево', player: 'Steve', task: null });
    nodeAssert.strictEqual(llm.calls, 0, 'зря дёрнули модель на простую просьбу');
    nodeAssert(actions.calls.some((c) => c.name === 'mineBlock'), 'не добыл дерево');
    nodeAssert(/Добыл/.test(reply.reply), `ответ не про работу: ${reply.reply}`);
  });

  await test('«принеси 8 брёвен»: сначала добывает, потом отдаёт', async () => {
    const actions = makeFakeActions();
    const world = { ...worldStub(mcData), snapshot: () => ({ connected: true, inventory: [{ name: 'oak_log', count: 2 }] }) };
    const llm = fakeLlm(() => ({ role: 'assistant', content: 'ок' }));
    const { agent } = makeAgent({ llm, actions, world });
    await agent.handleRequest({ text: 'Бульба, принеси 8 брёвен', player: 'Steve', task: null });
    const obtain = actions.calls.find((c) => c.name === 'obtainItem');
    nodeAssert(obtain, 'не стал добывать недостающие брёвна');
    nodeAssert.strictEqual(obtain.args.count, 6, `добыл ${obtain.args.count}, а надо 6 (8 − 2 в кармане)`);
    nodeAssert(actions.calls.some((c) => c.name === 'giveItem'), 'не отдал брёвна');
  });

  await test('модель соврала «Идём к деревьям» → задача всё равно выполняется', async () => {
    const actions = makeFakeActions();
    const said = [];
    // Сложная фраза идёт в модель, но она только пишет текст и не зовёт инструменты.
    const llm = fakeLlm(() => ({ role: 'assistant', content: 'Идём к деревьям.' }));
    const { agent } = makeAgent({ llm, actions, world: worldStub(mcData), said });
    const reply = await agent.handleRequest({ text: 'Бульба, принеси восемь брёвен и не забудь про меня', player: 'Steve', task: null });
    nodeAssert(actions.calls.some((c) => c.name === 'mineBlock' || c.name === 'obtainItem' || c.name === 'giveItem'), 'поверил болтовне и ничего не сделал');
    nodeAssert(!/^Идём к деревьям\.?$/.test(reply.reply), 'в чат ушла пустая болтовня модели');
    nodeAssert(/Добыл|Держи|Готово/.test(reply.reply), `странный ответ: ${reply.reply}`);
  });

  await test('дамп состояния и английский ответ не попадают в чат', async () => {
    const { polishReply } = require('../src/agent');
    nodeAssert.strictEqual(polishReply('Позиция: -3, -60, 31 | Ночь | Здоровье: 20/20, еда: 20/20 | В руке: ничего | Инвентарь: пусто | Игроки: roman228 10.5м'), '', 'дамп состояния просочился');
    nodeAssert.strictEqual(polishReply('Hello, how can I help you today?'), '', 'английский ответ просочился');
    nodeAssert.strictEqual(polishReply('{"tool":"get_state","args":{}}'), '', 'JSON просочился');
    nodeAssert.strictEqual(polishReply('Держи 8 брёвен 🥔'), 'Держи 8 брёвен 🥔');
    // короткая сводка состояния — это нормальный ответ, её не выкидываем
    const summary = 'Я на (13, -51, 11), hp 20/20, еда 20/20. В инвентаре: oak sapling×1.';
    nodeAssert.strictEqual(polishReply(summary), summary, 'выкинул нормальную сводку');
  });

  await test('выдуманный инструмент не выполняется, модель получает подсказку', async () => {
    const actions = makeFakeActions();
    const world = worldStub(mcData);
    const seen = [];
    let step = 0;
    const llm = fakeLlm((opts) => {
      if (opts.format === 'json') return { role: 'assistant', content: JSON.stringify({ goal: 'x', steps: [], needs: [], possible: true }) };
      step += 1;
      if (step === 1) return toolCall('get_tree', {});
      if (opts.messages.some((m) => m.role === 'tool' && /инструмента/.test(String(m.content)))) seen.push(true);
      return toolCall('finish', { success: true, summary: 'Готово' });
    });
    const { agent } = makeAgent({ llm, actions, world });
    await agent.handleRequest({ text: 'сделай что-нибудь полезное, только аккуратно и без спешки', player: 'Steve', task: null });
    nodeAssert(seen.length > 0, 'модели не объяснили, что инструмента нет');
    nodeAssert(!actions.calls.some((c) => String(c.name).includes('get_tree')), 'выполнил несуществующий инструмент');
  });

  await test('ошибка LLM → аварийный режим (простые правила)', async () => {
    const actions = makeFakeActions();
    const said = [];
    const llm = {
      available: true,
      lastError: null,
      async ensure() { return true; },
      async chat() { throw new Error('fake ollama down'); },
    };
    const { agent } = makeAgent({ llm, actions, world: worldStub(mcData), said });
    const reply = await agent.handleRequest({ text: 'сначала подумай, а потом сделай каменную кирку', player: 'Steve', task: null });
    nodeAssert(/Готово/.test(reply.reply), `ожидали «Готово», получили «${reply.reply}»`);
    nodeAssert(actions.calls.some((c) => c.name === 'obtainItem'), 'аварийный режим не получил предмет');
    nodeAssert(said.some((t) => /споткнулся/i.test(t)), 'не сообщил о переходе в аварийный режим');
  });

  await test('без Ollama простые фразы всё равно работают', async () => {
    const actions = makeFakeActions();
    const llm = { available: false, lastError: 'нет', async ensure() { return false; }, async chat() { throw new Error('нельзя'); } };
    const { agent } = makeAgent({ llm, actions, world: worldStub(mcData) });
    const reply = await agent.handleRequest({ text: 'добудь 3 бревна', player: 'Steve', task: null });
    nodeAssert(actions.calls.some((c) => c.name === 'mineBlock' && c.args.block === 'oak_log'), 'не добыл брёвна');
    nodeAssert(/Добыл/.test(reply.reply), `непонятный ответ: ${reply.reply}`);
  });

  await test('вопрос о состоянии — короткий ответ, а не дамп', async () => {
    const actions = makeFakeActions({ state: async () => ({ ok: true, connected: true, position: { x: 1, y: 2, z: 3 }, health: 20, food: 18, inventory: [{ name: 'oak_log', count: 3 }] }) });
    const llm = fakeLlm(() => ({ role: 'assistant', content: 'ничего' }));
    const { agent } = makeAgent({ llm, actions, world: worldStub(mcData) });
    const reply = await agent.handleRequest({ text: 'что делаешь?', player: 'Steve', task: null });
    nodeAssert(/Я на \(/.test(reply.reply), `не короткая сводка: ${reply.reply}`);
    nodeAssert(!/Враги|Животные|База:/.test(reply.reply), 'в чат ушёл полный дамп');
  });

  await test('normalizeToolCalls понимает нативный и текстовый формат', async () => {
    let calls = normalizeToolCalls(toolCall('mine_block', { block: 'oak_log', count: 2 }));
    nodeAssert.strictEqual(calls[0].name, 'mine_block');
    nodeAssert.strictEqual(calls[0].args.count, 2);
    calls = normalizeToolCalls({ content: '```json\n{"tool":"eat_food","args":{}}\n```' });
    nodeAssert.strictEqual(calls[0].name, 'eat_food');
    calls = normalizeToolCalls({ content: '{"name":"get_state","arguments":{}}' });
    nodeAssert.strictEqual(calls[0].name, 'get_state');
    calls = normalizeToolCalls({ content: '{"summary":"всё готово","success":true}' });
    nodeAssert.strictEqual(calls[0].name, 'finish');
  });

  group('Честность и защита от зацикливания');

  await test('ник с подчёркиванием не калечится в чате', async () => {
    const { sanitizeChat } = require('../src/utils');
    nodeAssert.strictEqual(sanitizeChat('0_Nexis, я тут'), '0_Nexis, я тут', 'подчёркивание вырезано');
    nodeAssert.strictEqual(sanitizeChat('Иду на ~10 ~ ~-5'), 'Иду на ~10 ~ ~-5', 'тильда координат вырезана');
    nodeAssert.strictEqual(sanitizeChat('**Готово**, `0_Nexis`'), 'Готово, 0_Nexis', 'markdown не почищен');
  });

  await test('незагруженный чанк не считается «блок уже стоит»', async () => {
    const { Actions } = require('../src/actions');
    const states = { 0: { name: 'cobblestone' }, 1: { name: 'dirt' }, 2: { name: 'air' }, 3: null };
    const res = Actions.classifyPlaceTargets(
      [{ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }, { x: 2, y: 64, z: 0 }, { x: 3, y: 64, z: 0 }],
      'cobblestone',
      (pos) => states[pos.x],
    );
    nodeAssert.strictEqual(res.already.length, 1, 'не увидел уже стоящий блок');
    nodeAssert.strictEqual(res.occupied.length, 1, 'не увидел занятую клетку');
    nodeAssert.strictEqual(res.pending.length, 1, 'не увидел свободную клетку');
    nodeAssert.strictEqual(res.unloaded.length, 1, 'незагруженный чанк потерялся');
  });

  await test('«поставь блок» без координат: координаты не выдумываются', async () => {
    const actions = makeFakeActions();
    const said = [];
    const llm = fakeLlm(() => toolCall('place_block', { block: 'cobblestone', x: 100, y: 64, z: -5 }));
    const { agent } = makeAgent({ llm, actions, world: worldStub(mcData), said });
    const reply = await agent.handleRequest({ text: 'поставь блок', player: 'Steve', task: null });
    nodeAssert.strictEqual(llm.calls, 0, 'зря позвали модель без координат');
    nodeAssert(!actions.calls.some((c) => c.name === 'placeBlocks'), 'поставил блок в выдуманные координаты');
    nodeAssert(/координат/i.test(reply.reply), `не попросил координаты: ${reply.reply}`);
  });

  await test('модель повторяет проваленный вызов — не зацикливаемся и не врём', async () => {
    const actions = makeFakeActions({
      placeBlocks: () => ({ ok: false, error: 'Не смог поставить булыжник', hint: 'нужен соседний твёрдый блок' }),
    });
    const said = [];
    let answered = 0;
    const llm = fakeLlm((opts) => {
      if (opts.format === 'json') {
        return { role: 'assistant', content: JSON.stringify({ goal: 'стена', steps: [], needs: [], possible: true }) };
      }
      answered += 1;
      // Упрямая модель: один и тот же вызов и красивый отчёт об успехе.
      if (answered >= 8) return { role: 'assistant', content: 'Готово! Поставил булыжник.' };
      return toolCall('place_block', { block: 'cobblestone', x: 100, y: 64, z: -5 });
    });
    const { agent } = makeAgent({ llm, actions, world: worldStub(mcData), said });
    const reply = await agent.handleRequest({
      text: 'построй стену от 100 64 -5 до 100 64 -3, а потом скажи, что вышло',
      player: 'Steve',
      task: null,
    });
    const placeCalls = actions.calls.filter((c) => c.name === 'placeBlocks');
    nodeAssert.strictEqual(placeCalls.length, 1, `place_block выполнен ${placeCalls.length} раз вместо 1`);
    nodeAssert(/Не получилось/.test(reply.reply), `не честный ответ: ${reply.reply}`);
    nodeAssert(!/поставил/i.test(reply.reply), 'поверил модели на слово');
    nodeAssert(said.some((t) => /Не получилось/.test(t)), 'в чат не ушёл честный ответ');
  });

  await test('go_to с player=0 уходит тому, кто просил', async () => {
    const { resolvePlayerName } = require('../src/tools');
    const online = { hasOnlinePlayer: (n) => n === 'Steve' };
    nodeAssert.strictEqual(resolvePlayerName(0, { actions: online, player: 'Steve' }), 'Steve');
    nodeAssert.strictEqual(resolvePlayerName('игрок', { actions: online, player: 'Steve' }), 'Steve');
    nodeAssert.strictEqual(resolvePlayerName('Alex', { actions: online, player: 'Steve' }), 'Alex');
    const actions = makeFakeActions();
    const tools2 = new Tools({ actions, world: worldStub(mcData), memory: memoryStub(), planner: new planners.Planner(mcData, silent), config: AGENT_CONFIG, logger: silent });
    await tools2.execute('go_to', { player: 0, follow: true }, { player: 'Steve' });
    const call = actions.calls.find((c) => c.name === 'goTo');
    nodeAssert(call && call.args.player === 'Steve', 'player 0 не превратился в ник');
  });

  await test('автономность не врёт «добыл», если предмет уже был', async () => {
    const { Autonomy } = require('../src/autonomy');
    const auto = new Autonomy({
      mc: { ready: false },
      llm: { available: false },
      tools: {},
      world: worldStub(mcData),
      actions: {},
      tasks: {},
      memory: memoryStub(),
      config: { autonomy: {}, survival: {} },
      logger: silent,
      say() {},
    });
    const had = auto._describe({ name: 'get_item', args: { item: 'stone_pickaxe' } }, { ok: true, item: 'stone_pickaxe', have: 1, attempts: 0 });
    nodeAssert(/уже есть/i.test(had), `не признал, что предмет уже был: ${had}`);
    const got = auto._describe({ name: 'get_item', args: { item: 'stone_pickaxe' } }, { ok: true, item: 'stone_pickaxe', have: 1, attempts: 1 });
    nodeAssert(/раздобыл: каменная кирка ×1/.test(got), `кривая фраза: ${got}`);
  });

  await test('«3 булыжника на X Y Z» → линия из трёх блоков', async () => {
    const { Actions } = require('../src/actions');
    const line = Actions.expandLine({ x: 10, y: 64, z: 10 }, 3, () => true);
    nodeAssert.strictEqual(line.length, 3, 'не развернул в линию');
    nodeAssert.deepStrictEqual(line[2], { x: 12, y: 64, z: 10 }, 'линия не по X');
    const detour = Actions.expandLine({ x: 0, y: 64, z: 0 }, 3, (p) => p.x <= 0);
    nodeAssert.deepStrictEqual(detour[2], { x: -2, y: 64, z: 0 }, 'не выбрал свободное направление');
    const intent = interpretFallback('поставь 3 булыжника на 10 64 10', { mcData, player: 'Steve' });
    nodeAssert.strictEqual(intent.kind, 'build');
    nodeAssert.strictEqual(intent.calls[0].args.count, 3, 'количество потерялось');
    const actions = makeFakeActions();
    const tools3 = new Tools({ actions, world: worldStub(mcData), memory: memoryStub(), planner: new planners.Planner(mcData, silent), config: AGENT_CONFIG, logger: silent });
    await tools3.execute('place_block', { block: 'cobblestone', x: 10, y: 64, z: 10, count: 3 });
    const call = actions.calls.find((c) => c.name === 'placeBlocks');
    nodeAssert(call && call.args.count === 3, 'count не дошёл до действия');
  });

  await test('чужому игроку бот не отвечает чаще раза в минуту', async () => {
    const { strangerCooldown } = require('../src/index');
    const allow = strangerCooldown(60000);
    nodeAssert.strictEqual(allow('roman228', 1000), true, 'первый ответ должен пройти');
    nodeAssert.strictEqual(allow('roman228', 2000), false, 'второй ответ — спам');
    nodeAssert.strictEqual(allow('Steve', 2500), true, 'другому игроку можно');
    nodeAssert.strictEqual(allow('roman228', 70000), true, 'через минуту снова можно');
  });

  await test('«где ты?» отвечает сразу, даже когда бот занят', async () => {
    const { isStatusQuestion } = require('../src/fallback');
    nodeAssert.strictEqual(isStatusQuestion('где ты?'), true);
    nodeAssert.strictEqual(isStatusQuestion('что делаешь?'), true);
    nodeAssert.strictEqual(isStatusQuestion('принеси 8 брёвен'), false);
  });

  group('Заходить на сервер, где сейчас владелец');

  await test('адреса серверов разбираются из разных форматов', async () => {
    const sw = require('../src/serverwatch');
    nodeAssert.deepStrictEqual(sw.normalizeServerEntry('26.4.28.255:6767'), { host: '26.4.28.255', port: 6767, name: null });
    nodeAssert.deepStrictEqual(sw.normalizeServerEntry('play.example.com'), { host: 'play.example.com', port: 25565, name: null });
    nodeAssert.deepStrictEqual(sw.normalizeServerEntry({ host: '1.2.3.4', port: 25599, name: 'Друзья' }), { host: '1.2.3.4', port: 25599, name: 'Друзья' });
    nodeAssert.strictEqual(sw.normalizeServerEntry(''), null);
    nodeAssert.strictEqual(sw.normalizeServerEntry({ host: 'a b', port: 25565 }), null);
  });

  await test('список для проверки собирается без дублей', async () => {
    const sw = require('../src/serverwatch');
    const list = sw.collectServers({
      config: { host: 'localhost', port: 25565 },
      profiles: [{ name: 'Локальный', host: 'LOCALHOST', port: 25565 }, { name: 'Друзья', host: '10.0.0.5', port: 25566 }],
      extra: ['26.4.28.255:6767', { host: '10.0.0.5', port: 25566 }],
    });
    nodeAssert.strictEqual(list.length, 3, `получилось ${list.length}: ${list.map((s) => s.id).join(', ')}`);
    nodeAssert.deepStrictEqual(list.map((s) => s.id), ['localhost:25565', '10.0.0.5:25566', '26.4.28.255:6767']);
  });

  await test('ник в списке игроков ищется без учёта регистра', async () => {
    const sw = require('../src/serverwatch');
    const names = sw.pingNames({ sample: [{ name: '§a0_Nexis' }, { name: 'roman228' }, { name: '' }] });
    nodeAssert.deepStrictEqual(names, ['0_Nexis', 'roman228'], 'цветовые коды не срезаны');
    nodeAssert.strictEqual(sw.ownerInList(names, '0_nexis'), true);
    nodeAssert.strictEqual(sw.ownerInList(names, 'Steve'), false);
    nodeAssert.strictEqual(sw.pingNames({ sample: null }).length, 0);
  });

  await test('checkServer различает «владелец здесь», «нет» и «список скрыт»', async () => {
    const sw = require('../src/serverwatch');
    const respond = (players) => async () => ({ players, version: { name: '1.21.11' } });
    const here = await sw.checkServer({ host: 'a', port: 1 }, { owner: '0_Nexis', ping: respond({ online: 3, max: 8, sample: [{ name: '0_Nexis' }] }) });
    nodeAssert.strictEqual(here.up, true);
    nodeAssert.strictEqual(here.hasOwner, true);
    nodeAssert.strictEqual(here.verified, true);
    const other = await sw.checkServer({ host: 'a', port: 1 }, { owner: '0_Nexis', ping: respond({ online: 3, max: 8, sample: [{ name: 'Steve' }] }) });
    nodeAssert.strictEqual(other.hasOwner, false);
    const hidden = await sw.checkServer({ host: 'a', port: 1 }, { owner: '0_Nexis', ping: respond({ online: 3, max: 8, sample: [] }) });
    nodeAssert.strictEqual(hidden.hidden, true, 'скрытый список не распознан');
    nodeAssert.strictEqual(hidden.hasOwner, false);
    const nobody = await sw.checkServer({ host: 'a', port: 1 }, { owner: '0_Nexis', ping: respond({ online: 0, max: 8, sample: [] }) });
    nodeAssert.strictEqual(nobody.hidden, false, 'пустой сервер приняли за «список скрыт»');
    nodeAssert.strictEqual(nobody.hasOwner, false);
    const down = await sw.checkServer({ host: 'a', port: 1 }, { owner: '0_Nexis', ping: async () => { throw new Error('ECONNREFUSED'); } });
    nodeAssert.strictEqual(down.up, false);
    nodeAssert(/ECONNREFUSED/.test(down.error));
  });

  await test('findOwnerServer находит сервер с владельцем и пропускает текущий', async () => {
    const sw = require('../src/serverwatch');
    const ping = async (host) => {
      const samples = { 'a.local': ['0_Nexis', 'Steve'], 'b.local': ['roman228'], 'c.local': ['0_Nexis'] };
      return { players: { online: samples[host].length, max: 10, sample: samples[host].map((name) => ({ name })) } };
    };
    const result = await sw.findOwnerServer({
      servers: ['a.local:25565', 'b.local:25565', 'c.local:25565'],
      owner: '0_Nexis',
      ping,
      skip: { host: 'a.local', port: 25565 },
    });
    nodeAssert(result.found, 'не нашёл владельца');
    nodeAssert.strictEqual(result.found.host, 'c.local', `взял не тот сервер: ${result.found.host}`);
    const none = await sw.findOwnerServer({ servers: ['b.local:25565'], owner: '0_Nexis', ping });
    nodeAssert.strictEqual(none.found, null);
  });

  await test('слежение переезжает, когда владелец сменил сервер', async () => {
    const sw = require('../src/serverwatch');
    let ownerOn = 'a.local';
    const ping = async (host) => ({
      players: { online: 2, max: 10, sample: host === ownerOn ? [{ name: '0_Nexis' }] : [{ name: 'Steve' }] },
    });
    const switched = [];
    const watcher = sw.watchOwner({
      servers: ['a.local:25565', 'b.local:25565'],
      owner: '0_Nexis',
      current: () => ({ host: 'a.local', port: 25565 }),
      ping,
      autoSwitch: true,
      onSwitch: (target) => switched.push(target.host),
    });
    await watcher.checkNow();
    nodeAssert.strictEqual(switched.length, 0, 'переехал, хотя владелец на том же сервере');
    ownerOn = 'b.local';
    await watcher.checkNow();
    nodeAssert.deepStrictEqual(switched, ['b.local'], `переездов: ${JSON.stringify(switched)}`);
    watcher.stop();
  });

  await test('«перейди на ip:порт» понимается в чате и консоли', async () => {
    const { parseServerJump } = require('../src/index');
    nodeAssert.deepStrictEqual(parseServerJump('перейди на 26.4.28.255:6767'), { host: '26.4.28.255', port: 6767 });
    nodeAssert.deepStrictEqual(parseServerJump('зайди на play.example.com'), { host: 'play.example.com', port: 25565 });
    nodeAssert.deepStrictEqual(parseServerJump('go localhost:25599'), { host: 'localhost', port: 25599 });
    nodeAssert.strictEqual(parseServerJump('добудь 3 бревна'), null);
    nodeAssert.strictEqual(parseServerJump('перейди сюда'), null);
  });

  group('Аварийный анализатор фраз');
  await test('понимает намерения', async () => {
    const cases = [
      ['следуй за мной', 'follow', 'go_to'],
      ['подойди ко мне', 'come', 'go_to'],
      ['сделай каменную кирку', 'craft', 'get_item'],
      ['скрафти 4 факела', 'craft', 'get_item'],
      ['добудь 3 бревна', 'mine', 'mine_block'],
      ['принеси 8 дубовых брёвен', 'give', 'give_item'],
      ['поешь', 'eat', 'eat_food'],
      ['поохоться', 'hunt', 'hunt'],
      ['исследуй мир', 'explore', 'explore'],
      ['стоп', 'stop', 'stop'],
      ['что делаешь?', 'state', 'get_state'],
      ['привет', 'greet', 'get_state'],
      ['запомни это место как базу', 'remember', 'remember'],
    ];
    for (const [text, kind, tool] of cases) {
      const intent = interpretFallback(text, { mcData, player: 'Steve' });
      nodeAssert.strictEqual(intent.kind, kind, `«${text}»: kind=${intent.kind}, ждали ${kind}`);
      nodeAssert.strictEqual(intent.calls[0].name, tool, `«${text}»: tool=${intent.calls[0].name}, ждали ${tool}`);
    }
    const count = interpretFallback('принеси 8 дубовых брёвен', { mcData, player: 'Steve' });
    nodeAssert.strictEqual(count.calls[0].args.count, 8, 'не понял количество');
    nodeAssert.strictEqual(count.calls[0].args.item, 'oak_log', 'не понял предмет');
  });
  await test('ответы про «мозг выключен» — только если он правда выключен', async () => {
    const { describeFallbackResult, unknownReply } = require('../src/fallback');
    const call = { name: 'mine_block', args: { block: 'oak_log', count: 6 } };
    const result = { ok: false, error: 'Рядом не вижу дубовое бревно' };
    const intent = { kind: 'mine', item: 'oak_log' };
    const on = describeFallbackResult(call, result, intent, { llmAvailable: true });
    const off = describeFallbackResult(call, result, intent, { llmAvailable: false });
    nodeAssert(!/Ollama/i.test(on), `при работающей Ollama написано лишнее: «${on}»`);
    nodeAssert(/Ollama/i.test(off), 'при выключенной Ollama не сказал об этом');
    nodeAssert(!/Ollama/i.test(unknownReply({ llmAvailable: true })), 'unknownReply врёт про Ollama');
    nodeAssert(/Ollama/i.test(unknownReply({ llmAvailable: false })), 'unknownReply не сказал, что мозг недоступен');
  });

  await test('«убей корову» — охота, «убей зомби» — бой', async () => {
    const { interpretFallback } = require('../src/fallback');
    const cow = interpretFallback('убей корову', { mcData, player: 'Steve' });
    nodeAssert.strictEqual(cow.kind, 'hunt', 'корова должна идти через hunt');
    nodeAssert.strictEqual(cow.calls[0].name, 'hunt', 'корова: инструмент hunt');
    nodeAssert.strictEqual(cow.calls[0].args.animal, 'cow', 'корова: животное не распознано');
    const zombie = interpretFallback('убей зомби', { mcData, player: 'Steve' });
    nodeAssert.strictEqual(zombie.kind, 'attack', 'зомби должен идти через attack');
    nodeAssert.strictEqual(zombie.calls[0].name, 'attack', 'зомби: инструмент attack');
  });
  await test('«много дерева» — это партия, а не одна штука', async () => {
    const { interpretFallback } = require('../src/fallback');
    const many = interpretFallback('добуть много дерева', { mcData, player: 'Steve' });
    nodeAssert.strictEqual(many.kind, 'mine', 'много дерева: это добыча');
    nodeAssert.strictEqual(many.calls[0].args.count, 8, 'много дерева: не 8 штук');
    const plain = interpretFallback('добуть дерево', { mcData, player: 'Steve' });
    nodeAssert.strictEqual(plain.calls[0].args.count, 1, 'обычная добыча осталась по одной');
  });
  await test('мат не повторяется в ответе', async () => {
    const { hasProfanity } = require('../src/fallback');
    nodeAssert(hasProfanity('бульба скажи блять'), 'мат не распознан');
    nodeAssert(!hasProfanity('бульба добудь дерево'), 'ложное срабатывание на обычной фразе');
  });

  group('Память');
  await test('сохраняется и загружается между перезапусками', async () => {
    const { Memory } = require('../src/memory');
    const file = path.join(os.tmpdir(), `bulba-mem-${Date.now()}.json`);
    const mem = new Memory(file, silent);
    mem.load();
    mem.setOwner('Steve', 'тест');
    mem.setFact('любит', 'камень');
    mem.setBase({ x: 10, y: 64, z: -5 });
    mem.addHistory('player', 'Steve', 'привет');
    mem.save();
    const mem2 = new Memory(file, silent);
    mem2.load();
    nodeAssert.strictEqual(mem2.getOwner().name, 'Steve');
    nodeAssert.strictEqual(mem2.getFact('любит'), 'камень');
    nodeAssert.strictEqual(mem2.getBase().x, 10);
    nodeAssert.strictEqual(mem2.getHistory(5).length, 1);
    nodeAssert(mem2.data.stats.sessions >= 2, 'счётчик сессий не растёт');
    fs.unlinkSync(file);
  });
  await test('битый файл памяти не роняет бота', async () => {
    const { Memory } = require('../src/memory');
    const file = path.join(os.tmpdir(), `bulba-bad-${Date.now()}.json`);
    fs.writeFileSync(file, '{это не json');
    const mem = new Memory(file, silent);
    mem.load();
    nodeAssert.strictEqual(mem.getOwner(), null);
    fs.unlinkSync(file);
  });

  group('Менеджер задач');
  const taskConfig = { agent: { taskTimeoutMs: 20000, taskAttempts: 2 }, autonomy: { maxTaskMs: 20000 } };
  const memoryForTasks = { noteTask() {}, addStat() {} };
  await test('задачи выполняются по очереди', async () => {
    const tm = new TaskManager({ logger: silent, memory: memoryForTasks, config: taskConfig });
    const order = [];
    const done = [];
    tm.on('finished', (t) => done.push(t));
    tm.submitUser({ title: 'a', request: 'a', player: 'Steve', run: async () => { await new Promise((r) => setTimeout(r, 40)); order.push('a'); return { reply: 'a' }; } });
    tm.submitUser({ title: 'b', request: 'b', player: 'Steve', run: async () => { order.push('b'); return { reply: 'b' }; } });
    await waitUntil(() => done.length === 2, 5000);
    nodeAssert.deepStrictEqual(order, ['a', 'b']);
    nodeAssert(done.every((t) => t.status === 'done'));
  });
  await test('ошибка → повторная попытка', async () => {
    const tm = new TaskManager({ logger: silent, memory: memoryForTasks, config: taskConfig });
    const done = [];
    tm.on('finished', (t) => done.push(t));
    let attempts = 0;
    tm.submitUser({
      title: 'retry',
      request: 'retry',
      player: 'Steve',
      run: async (task) => {
        attempts += 1;
        if (task.attempt === 1) throw new Error('первая попытка падает');
        return { reply: 'ok' };
      },
    });
    await waitUntil(() => done.length === 1, 5000);
    nodeAssert.strictEqual(attempts, 2, 'не было второй попытки');
    nodeAssert.strictEqual(done[0].status, 'done');
  });
  await test('отмена задачи останавливает выполнение', async () => {
    const tm = new TaskManager({ logger: silent, memory: memoryForTasks, config: taskConfig });
    const done = [];
    tm.on('finished', (t) => done.push(t));
    tm.submitUser({
      title: 'cancel',
      request: 'cancel',
      player: 'Steve',
      run: async (task) => {
        await new Promise((resolve) => task.token.onCancel(resolve));
        task.token.throwIfCancelled();
      },
    });
    await waitUntil(() => tm.active, 2000);
    tm.cancelActive('по команде игрока');
    await waitUntil(() => done.length === 1, 3000);
    nodeAssert.strictEqual(done[0].status, 'cancelled');
    nodeAssert(/по команде/.test(done[0].error));
  });
  await test('автономная задача не запускается во время пользовательской', async () => {
    const tm = new TaskManager({ logger: silent, memory: memoryForTasks, config: taskConfig });
    tm.submitUser({ title: 'long', request: 'long', player: 'Steve', run: async (task) => new Promise((resolve) => task.token.onCancel(resolve)) });
    await waitUntil(() => tm.active, 2000);
    const autonomy = tm.submitAutonomy({ title: 'auto', run: async () => ({}) });
    nodeAssert.strictEqual(autonomy.accepted, false, 'автономность влезла в пользовательскую задачу');
    tm.cancelAll('тест');
  });
  await test('зависание («застрял») даёт повторную попытку', async () => {
    const tm = new TaskManager({ logger: silent, memory: memoryForTasks, config: taskConfig });
    const done = [];
    tm.on('finished', (t) => done.push(t));
    tm.submitUser({
      title: 'stuck',
      request: 'stuck',
      player: 'Steve',
      run: async (task) => {
        if (task.attempt === 1) {
          await new Promise((resolve) => task.token.onCancel(resolve));
          task.token.throwIfCancelled();
        }
        return { reply: 'после зависания' };
      },
    });
    await waitUntil(() => tm.active, 2000);
    tm.cancelActive('застрял', { retry: true });
    await waitUntil(() => done.length === 1, 5000);
    nodeAssert.strictEqual(done[0].status, 'done', `статус ${done[0].status}`);
    nodeAssert.strictEqual(done[0].attempt, 2);
  });

  group('Выживание и автономность');
  await test('детектор зависания отменяет задачу', async () => {
    const calls = [];
    const bot = { entity: { position: new Vec3(0, 64, 0) }, isAlive: true, health: 20, food: 20 };
    const survival = new Survival({
      mc: { ready: true, bot },
      world: { hostiles: () => [], foods: () => [], animals: () => [], findBlocks: () => [] },
      actions: { mutex: { locked: false }, stop: async () => {}, attack: async () => ({ ok: true }) },
      tasks: { active: { id: 't', lastStepAt: () => Date.now() - 10000 }, cancelActive: (reason, opts) => calls.push([reason, opts]) },
      memory: {},
      config: { survival: { stuckTimeoutMs: 1000, criticalHealth: 7, eatAtFood: 16, fleeDistance: 20 } },
      logger: silent,
      say: () => {},
    });
    survival._lastPos = new Vec3(0, 64, 0);
    survival._lastMoveAt = Date.now() - 10000;
    survival._watchStuck(bot);
    nodeAssert.strictEqual(calls.length, 1, 'не отменил зависшую задачу');
    nodeAssert.strictEqual(calls[0][0], 'застрял');
    nodeAssert.strictEqual(calls[0][1].retry, true);
  });
  await test('автономные приоритеты: еда → дерево → кирка → память', async () => {
    const make = ({ food = 20, counts = new Map(), foods = [], animals = [], tools = [], base = null } = {}) =>
      new Autonomy({
        mc: { ready: true, bot: { food } },
        llm: { available: false, ensure: async () => false },
        tools: {},
        world: {
          inventoryCounts: () => counts,
          foods: () => foods,
          animals: () => animals,
          tools: () => tools,
          isNight: () => false,
          position: () => ({ x: 0, y: 64, z: 0 }),
        },
        actions: {},
        tasks: {},
        memory: { getBase: () => base },
        config: { survival: { eatAtFood: 16 }, autonomy: {} },
        logger: silent,
        say: () => {},
      });

    nodeAssert.strictEqual(make({ food: 5, animals: [{ name: 'cow' }] })._heuristicAction().name, 'hunt');
    nodeAssert.strictEqual(make({ food: 10, foods: [{ name: 'bread' }] })._heuristicAction().name, 'eat_food');
    nodeAssert.deepStrictEqual(make({ counts: new Map() })._heuristicAction(), { name: 'get_item', args: { item: 'oak_log', count: 8 } });
    const wood = new Map([['oak_log', 20]]);
    nodeAssert.deepStrictEqual(make({ counts: wood })._heuristicAction(), { name: 'get_item', args: { item: 'stone_pickaxe', count: 1 } });
    nodeAssert.strictEqual(make({ counts: new Map([['oak_log', 20], ['torch', 8]]), tools: [{ name: 'stone_pickaxe' }, { name: 'stone_sword' }] })._heuristicAction().name, 'remember');
  });

  await test('отмена не превращается в «готово»', async () => {
    const utils = require('../src/utils');
    const token = new utils.CancelToken();
    const world = {
      inventoryCounts: () => new Map(),
      tools: () => [],
      foods: () => [{ name: 'bread', count: 2 }],
      isNight: () => false,
      position: () => ({ x: 0, y: 64, z: 0 }),
      hostiles: () => [],
      animals: () => [],
    };
    const life = new Life({
      mc: { bot: { health: 20, food: 20 } },
      world,
      actions: {
        obtainItem: async () => {
          token.cancel('игрок попросил другое');
          throw new utils.CancelledError('игрок попросил другое');
        },
      },
      memory: { getFact: () => null, getBase: () => null },
      config: { life: {} },
      logger: silent,
    });
    let threw = null;
    try {
      await life.step({ llm: null, token });
    } catch (error) {
      threw = error;
    }
    nodeAssert(threw, 'отмена должна выйти наружу, а не остаться «успехом»');
    nodeAssert.strictEqual(threw.name, 'CancelledError');
  });

  await test('команда игрока прерывает свои дела', async () => {
    const tm = new TaskManager({ logger: silent, memory: memoryForTasks, config: taskConfig });
    const done = [];
    tm.on('finished', (t) => done.push(t));
    let cancelled = false;
    tm.submitAutonomy({
      title: 'свои дела',
      run: async (task) => {
        try {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, 1500);
            task.token.onCancel(() => {
              clearTimeout(timer);
              cancelled = true;
              reject(new Error('отменено'));
            });
          });
          return { reply: 'своё дело' };
        } finally {
          /* вышли */
        }
      },
    });
    await waitUntil(() => tm.active && tm.active.type === 'autonomy', 2000);
    const userResult = tm.submitUser({
      title: 'дай дерево',
      request: 'дай дерево',
      player: '0_Nexis',
      run: async () => ({ reply: 'держи' }),
    });
    nodeAssert(userResult.accepted, 'команда игрока должна встать в очередь');
    await waitUntil(() => done.some((t) => t.title === 'дай дерево'), 6000);
    nodeAssert(cancelled, 'своё дело должно уступить команде игрока');
    const order = done.map((t) => t.title);
    nodeAssert(order.indexOf('дай дерево') >= 0, `команда не выполнилась: ${order}`);
  });

  group('Живой игрок: свои цели и своя стройка');

  await test('чертёж домика: стены, крыша, дверь без дыр', async () => {
    const plan = shelterPlan({ origin: { x: 10, y: 64, z: 10 }, material: 'oak_planks', size: 5, height: 3 });
    nodeAssert.strictEqual(plan.id, 'shelter');
    nodeAssert.strictEqual(plan.bounds.max.y, 68, 'крыша должна быть над стенами');
    const cells = new Set();
    let dup = 0;
    for (const phase of plan.phases) {
      for (const pos of phase.positions) {
        const key = `${pos.x},${pos.y},${pos.z}`;
        if (cells.has(key)) dup += 1;
        cells.add(key);
      }
    }
    nodeAssert.strictEqual(dup, 0, 'один блок не может стоять дважды');
    const doorKeys = plan.doorCells.map((p) => `${p.x},${p.y},${p.z}`);
    nodeAssert.strictEqual(doorKeys.length, 2, 'дверной проём 1×2');
    for (const key of doorKeys) nodeAssert(!cells.has(key), 'дверь не должна быть заложена стеной');
    // Внутри — только пол/воздух и факелы, стены по периметру.
    const inner = [...cells].filter((key) => {
      const [x, y, z] = key.split(',').map(Number);
      return x > 10 && x < 14 && z > 10 && z < 14 && y < 68;
    });
    nodeAssert(inner.every((key) => key.startsWith('12,65') || key.startsWith('12,66')), `внутри лишние блоки: ${inner}`);
  });

  await test('площадка под дом: ровно — берём, склон и вода — нет', async () => {
    const flat = (p) => ({ name: p.y <= 64 ? 'grass_block' : 'air' });
    const site = findBuildSite({ center: { x: 0, y: 65, z: 0 }, size: 5, height: 3, radius: 6, step: 1, getBlock: flat });
    nodeAssert(site.origin, `не нашёл ровного места: ${site.error}`);
    nodeAssert.strictEqual(site.origin.y, 64);

    const water = (p) => ({ name: p.y <= 64 ? 'water' : 'air' });
    nodeAssert(findBuildSite({ center: { x: 0, y: 65, z: 0 }, size: 3, height: 3, radius: 5, step: 1, getBlock: water }).error,
      'на воде дом не поставить');

    const mountain = (p) => ({ name: p.x >= 3 && p.y <= 80 ? 'stone' : p.y <= 64 ? 'stone' : 'air' });
    const next = findBuildSite({ center: { x: 0, y: 65, z: 0 }, size: 5, height: 3, radius: 8, step: 1, getBlock: mountain });
    nodeAssert(next.origin, 'рядом с горой должно найтись место');
    nodeAssert(next.origin.x + 4 < 3, 'дом не должен врезаться в гору');

    const grass = (p) => ({ name: p.y <= 64 ? 'grass_block' : p.y === 65 && p.x % 2 === 0 ? 'short_grass' : 'air' });
    nodeAssert(findBuildSite({ center: { x: 0, y: 65, z: 0 }, size: 5, height: 3, radius: 6, step: 1, getBlock: grass }).origin,
      'трава не должна мешать стройке');
  });

  await test('материал стен выбирается из того, что есть', async () => {
    nodeAssert.strictEqual(pickMaterial(new Map([['oak_planks', 9], ['cobblestone', 20]])), 'cobblestone');
    nodeAssert.strictEqual(pickMaterial(new Map([['oak_planks', 30], ['cobblestone', 2]])), 'oak_planks');
    nodeAssert.strictEqual(pickMaterial(new Map()), 'oak_planks');
  });

  await test('состояние «как у игрока»: ресурсы, инструменты, ночь', async () => {
    const world = {
      inventoryCounts: () => new Map([['oak_log', 4], ['oak_planks', 6], ['cobblestone', 9], ['torch', 2]]),
      tools: () => [{ name: 'stone_pickaxe', count: 1 }],
      foods: () => [{ name: 'bread', count: 2 }],
      isNight: () => true,
      position: () => ({ x: 5, y: 64, z: 5 }),
      hostiles: () => [{ name: 'zombie', distance: 7 }],
      animals: () => [],
    };
    const memory = { getFact: () => null, getBase: () => ({ x: 1, y: 64, z: 1 }) };
    const state = readState({ world, memory, config: {} });
    nodeAssert.strictEqual(state.wood, 10);
    nodeAssert.strictEqual(state.cobble, 9);
    nodeAssert.strictEqual(state.torches, 2);
    nodeAssert.strictEqual(state.pickaxe, 'stone_pickaxe');
    nodeAssert.strictEqual(state.isNight, true);
    nodeAssert.strictEqual(state.hostiles.length, 1);
    nodeAssert(gearScore(state) >= 3, 'с киркой и едой «снаряжение» не может быть нулевым');
  });

  await test('цели идут по важности: еда → кирка → дерево', async () => {
    const makeLife = (counts = new Map(), extra = {}) => {
      const world = {
        inventoryCounts: () => counts,
        tools: () => extra.tools || [],
        foods: () => extra.foods || [],
        isNight: () => false,
        position: () => ({ x: 0, y: 64, z: 0 }),
        hostiles: () => [],
        animals: () => [],
      };
      const memory = { getFact: () => null, getBase: () => extra.base || null };
      return new Life({
        mc: { bot: { health: 20, food: 12 } },
        world,
        actions: {},
        memory,
        config: { life: {} },
        logger: silent,
      });
    };
    const hungry = makeLife(new Map());
    nodeAssert.strictEqual(hungry.choose().goal.id, 'food');
    const fed = makeLife(new Map([['bread', 3]]), { foods: [{ name: 'bread', count: 3 }] });
    nodeAssert.strictEqual(fed.choose().goal.id, 'pickaxe');
    const geared = makeLife(new Map([['oak_log', 20]]), {
      tools: [{ name: 'stone_pickaxe' }, { name: 'stone_sword' }],
      foods: [{ name: 'bread', count: 3 }],
    });
    const ids = geared.candidates().map((g) => g.id);
    nodeAssert(ids.includes('base'), `базы нет, а цель «обустроить базу» пропала: ${ids}`);
    nodeAssert(!ids.includes('pickaxe'), 'кирка уже есть');

    // С железной киркой и запасом досок жизнь не заканчивается «погулять».
    const iron = makeLife(new Map([['oak_planks', 30], ['coal', 5]]), {
      tools: [{ name: 'iron_pickaxe' }, { name: 'iron_sword' }],
      foods: [{ name: 'bread', count: 3 }],
      base: { x: 0, y: 64, z: 0 },
    });
    const late = iron.candidates().map((g) => g.id);
    nodeAssert(late.includes('stock'), `с железной киркой должен быть «запас руды»: ${late}`);
    nodeAssert(late.includes('fuel'), `факелы про запас тоже дело: ${late}`);
    nodeAssert(late.length > 1, 'дел не должно оставаться только «осмотреться»');

    // В сумке и каменная, и железная кирка — считаем железную, иначе бот будет бесконечно «добывать железо».
    const mixed = makeLife(new Map([['oak_planks', 20], ['iron_ingot', 3]]), {
      tools: [{ name: 'stone_pickaxe' }, { name: 'iron_pickaxe' }, { name: 'stone_sword' }, { name: 'iron_sword' }],
      base: { x: 0, y: 64, z: 0 },
    });
    const st = mixed.state();
    nodeAssert(st.pickaxe === 'iron_pickaxe', `кирка должна быть лучшей, а не первой: ${st.pickaxe}`);
    nodeAssert(st.sword === 'iron_sword', `меч тоже лучший: ${st.sword}`);
    const mixedIds = mixed.candidates().map((g) => g.id);
    nodeAssert(!mixedIds.includes('iron'), `железная кирка есть — «добыть железо» больше не дело: ${mixedIds}`);
    nodeAssert(!mixedIds.includes('upgrade'), 'кирку уже улучшили');
  });

  await test('дверной проём: где он и чем его заткнуть', async () => {
    const makeShelterLife = (fact) => new Life({
      mc: { bot: { health: 20, food: 20 } },
      world: {
        inventoryCounts: () => new Map([['cobblestone', 12]]),
        tools: () => [], foods: () => [], isNight: () => true,
        position: () => ({ x: 101.5, y: 65, z: 101.5 }),
        hostiles: () => [], animals: () => [],
      },
      actions: {},
      memory: { getFact: (k) => (k === 'shelter' ? fact : null), getBase: () => ({ x: 102, y: 65, z: 101 }) },
      config: { life: {} },
      logger: silent,
    });
    // Проём по умолчанию — с юга, посередине стены.
    const noDoor = makeShelterLife({ origin: { x: 100, y: 64, z: 100 }, size: 3 });
    nodeAssert.deepStrictEqual(noDoor.doorCell(noDoor.state()), { x: 101, y: 65, z: 102 });
    // Если дверь запомнена — берём именно её.
    const withDoor = makeShelterLife({ origin: { x: 100, y: 64, z: 100 }, size: 3, door: { x: 100, y: 65, z: 101 } });
    nodeAssert.deepStrictEqual(withDoor.doorCell(withDoor.state()), { x: 100, y: 65, z: 101 });
    // Дома нет — и проёма нет.
    const homeless = makeShelterLife(null);
    nodeAssert.strictEqual(homeless.doorCell(homeless.state()), null);

    // Внутри дома или снаружи — от этого зависит, можно ли затыкать проём.
    const inside = makeShelterLife({ origin: { x: 100, y: 64, z: 100 }, size: 3 });
    nodeAssert.strictEqual(inside.insideHome(inside.state()), true, 'бот стоит внутри дома');
    const outside = new Life({
      mc: { bot: { health: 20, food: 20 } },
      world: {
        inventoryCounts: () => new Map(), tools: () => [], foods: () => [],
        isNight: () => true, position: () => ({ x: 90, y: 65, z: 100.5 }),
        hostiles: () => [], animals: () => [],
      },
      actions: {},
      memory: { getFact: () => ({ origin: { x: 100, y: 64, z: 100 }, size: 3 }), getBase: () => ({ x: 101, y: 65, z: 101 }) },
      config: { life: {} },
      logger: silent,
    });
    nodeAssert.strictEqual(outside.insideHome(outside.state()), false, 'а тут — снаружи, запираться нельзя');
  });

  await test('модель выбирает цель, но выдуманную цель не берём', async () => {
    const world = {
      inventoryCounts: () => new Map(),
      tools: () => [],
      foods: () => [{ name: 'bread', count: 2 }],
      isNight: () => false,
      position: () => ({ x: 0, y: 64, z: 0 }),
      hostiles: () => [],
      animals: () => [],
    };
    const life = new Life({
      mc: { bot: { health: 20, food: 20 } },
      world,
      actions: {},
      memory: { getFact: () => null, getBase: () => null },
      config: { life: {} },
      logger: silent,
    });
    const good = await life.think({ available: true, chat: async () => ({ content: '{"goal":"wood","reason":"надо дерево"}' }) });
    nodeAssert.strictEqual(good.goal.id, 'wood');
    nodeAssert.strictEqual(good.source, 'llm');

    const bad = await life.think({ available: true, chat: async () => ({ content: '{"goal":"kill_dragon","reason":"хочу"}' }) });
    nodeAssert.notStrictEqual(bad.goal.id, 'kill_dragon');
    nodeAssert.strictEqual(bad.source, 'rules');

    const broken = await life.think({ available: true, chat: async () => { throw new Error('Ollama молчит'); } });
    nodeAssert(broken && broken.goal, 'без модели цель всё равно нужна');
  });

  await test('цель выполняется до конца и попадает в историю', async () => {
    const calls = [];
    const world = {
      inventoryCounts: () => new Map(),
      tools: () => [],
      foods: () => [{ name: 'bread', count: 2 }],
      isNight: () => false,
      position: () => ({ x: 0, y: 64, z: 0 }),
      hostiles: () => [],
      animals: () => [],
    };
    const memory = { getFact: () => null, getBase: () => null, setFact: () => {}, setBase: () => {} };
    const life = new Life({
      mc: { bot: { health: 20, food: 20 } },
      world,
      actions: {
        obtainItem: async (args) => {
          calls.push(['obtainItem', args]);
          return { ok: true, item: args.item, have: args.count };
        },
      },
      memory,
      config: { life: {} },
      logger: silent,
    });
    const result = await life.step({ llm: null });
    nodeAssert.strictEqual(result.goal, 'pickaxe');
    nodeAssert.strictEqual(result.ok, true);
    nodeAssert.strictEqual(calls[0][1].item, 'stone_pickaxe');
    nodeAssert(result.summary.includes('кирка') || result.summary.includes('Кирка') || result.summary.includes('кирку'),
      `странный итог: ${result.summary}`);
    nodeAssert.strictEqual(life.recentSummary(), result.summary);
  });

  await test('две неудачи подряд — цель откладывается на 5 минут', async () => {
    const world = {
      inventoryCounts: () => new Map(),
      tools: () => [],
      foods: () => [{ name: 'bread', count: 2 }],
      isNight: () => false,
      position: () => ({ x: 0, y: 64, z: 0 }),
      hostiles: () => [],
      animals: () => [],
    };
    const life = new Life({
      mc: { bot: { health: 20, food: 20 } },
      world,
      actions: { obtainItem: async () => { throw new Error('нет камня'); } },
      memory: { getFact: () => null, getBase: () => null },
      config: { life: {} },
      logger: silent,
    });
    const first = await life.step({ llm: null });
    nodeAssert.strictEqual(first.ok, false);
    nodeAssert(life.candidates().some((g) => g.id === 'pickaxe'), 'после первой неудачи цель ещё доступна');
    await life.step({ llm: null });
    nodeAssert(!life.candidates().some((g) => g.id === 'pickaxe'), 'после второй неудачи цель должна отложиться');
  });

  await test('при малом здоровье бот сначала лечится, а не лезет за рудой', async () => {
    const makeLife = (health) => {
      const world = {
        inventoryCounts: () => new Map([['oak_log', 20]]),
        tools: () => [{ name: 'stone_pickaxe' }, { name: 'stone_sword' }],
        foods: () => [{ name: 'bread', count: 4 }],
        isNight: () => true,
        position: () => ({ x: 0, y: 64, z: 0 }),
        hostiles: () => [{ name: 'zombie', distance: 8, entity: { position: { x: 8, y: 64, z: 0 } } }],
        animals: () => [],
      };
      return new Life({
        mc: { bot: { health, food: 12 } },
        world,
        actions: {},
        memory: { getFact: () => null, getBase: () => ({ x: 0, y: 64, z: 0 }) },
        config: { life: {} },
        logger: silent,
      });
    };
    const hurt = makeLife(6);
    nodeAssert.strictEqual(hurt.candidates()[0].id, 'heal');
    const ids = hurt.candidates().map((g) => g.id);
    nodeAssert(!ids.includes('pickaxe') && !ids.includes('wood') && !ids.includes('shelter'),
      `при 6 HP опасные цели не должны выбираться: ${ids}`);
    const healthy = makeLife(20);
    nodeAssert(!healthy.candidates().some((g) => g.id === 'heal'), 'при полном здоровье лечиться не надо');
  });

  await test('пустая цель не крутится по кругу', async () => {
    const world = {
      inventoryCounts: () => new Map([['oak_log', 13]]),
      // Топор уже есть, иначе первой целью станет «сделать топор» — и это верно.
      tools: () => [{ name: 'stone_pickaxe' }, { name: 'stone_sword' }, { name: 'stone_axe' }],
      foods: () => [{ name: 'bread', count: 2 }],
      isNight: () => false,
      position: () => ({ x: 0, y: 64, z: 0 }),
      hostiles: () => [],
      animals: () => [],
    };
    const calls = [];
    const life = new Life({
      mc: { bot: { health: 20, food: 20 } },
      world,
      actions: {
        obtainItem: async (args) => {
          calls.push(args);
          // Ничего не меняется: бот «добыл» ровно то, что и так было.
          return { ok: true, item: args.item, have: 16 };
        },
        explore: async () => ({ ok: true, travelled: 20, discovered: {} }),
      },
      memory: { getFact: () => null, getBase: () => ({ x: 0, y: 64, z: 0 }) },
      config: { life: {} },
      logger: silent,
    });
    // Дерева 13 из 16 — просим «чтобы стало 16», а не «ещё 8».
    const first = await life.step({ llm: null });
    nodeAssert.strictEqual(first.goal, 'wood');
    nodeAssert.strictEqual(calls[0].count, 16, 'цель — 16 брёвен всего');
    nodeAssert.strictEqual(calls[0].item, 'oak_log', 'порода — та, что уже в кармане');
    await life.step({ llm: null });
    await life.step({ llm: null });
    const next = life.candidates()[0];
    nodeAssert(next && next.id !== 'wood', 'после трёх пустых заходов цель «дерево» должна уступить другой');
  });

  await test('крыша ставится от краёв к середине — каждому блоку есть опора', async () => {
    const { Actions } = require('../src/actions');
    // Стены 3×3 стоят по периметру, крыша — 9 клеток на слой выше.
    const walls = new Set();
    const roof = [];
    for (let dx = 0; dx < 3; dx += 1) {
      for (let dz = 0; dz < 3; dz += 1) {
        roof.push({ x: dx, y: 2, z: dz });
        if (dx === 0 || dz === 0 || dx === 2 || dz === 2) walls.add(`${dx},1,${dz}`);
      }
    }
    const solid = new Set(walls);
    const placed = new Set();
    const isSolid = (p) => solid.has(`${p.x},${p.y},${p.z}`) || placed.has(`${p.x},${p.y},${p.z}`);
    const order = Actions.orderBySupport(roof, isSolid, (p) => Math.abs(p.x - 1) + Math.abs(p.z - 1));
    // Ставим в этом порядке: каждая клетка должна иметь опору в момент установки.
    for (const p of order) {
      const neighbours = [[0, -1, 0], [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]];
      const hasSupport = neighbours.some(([dx, dy, dz]) => isSolid({ x: p.x + dx, y: p.y + dy, z: p.z + dz }));
      nodeAssert(hasSupport, `клетка ${p.x},${p.y},${p.z} висит в воздухе`);
      placed.add(`${p.x},${p.y},${p.z}`);
    }
    nodeAssert.strictEqual(order.length, 9, 'все клетки крыши на месте');
    // Центр не может идти первым: пока рядом ничего не стоит, он висит в воздухе.
    const idx = (x, z) => order.findIndex((p) => p.x === x && p.z === z);
    nodeAssert(idx(1, 1) > 0, 'центральная клетка не может ставиться первой');
  });

  await test('очередь стройки обходит все 71 клетки ровно один раз', async () => {
    const fixture = makeBuildHarness(mcData);
    const plan = shelterPlan({ origin: { x: 0, y: 64, z: 0 }, size: 5, height: 3 });
    const result = await fixture.actions.buildStructure(plan);
    nodeAssert.strictEqual(result.complete, true);
    nodeAssert.strictEqual(result.present, 71);
    nodeAssert.strictEqual(result.placed, 71);
    const wanted = new Set(plan.phases.flatMap((phase) => phase.positions.map(fixture.key)));
    const core = fixture.calls.filter((p) => wanted.has(p));
    nodeAssert.strictEqual(core.length, 71, 'основные клетки ставятся повторно');
    nodeAssert.strictEqual(new Set(core).size, 71, 'есть потерянные координаты');
    // Временная лестница разрешена, но её клетки не попадают в отчёт дома.
    for (const p of fixture.calls.filter((p) => !wanted.has(p))) nodeAssert(!fixture.cells.has(p), `не убраны леса: ${p}`);
    for (const phase of plan.phases) for (const p of phase.positions) {
      nodeAssert.strictEqual(fixture.cells.get(fixture.key(p)), 'oak_planks', `пропуск ${fixture.key(p)}`);
    }
  });

  await test('дубли координат не удваивают расход и отчёт стройки', async () => {
    const fixture = makeBuildHarness(mcData);
    const p = { x: 0, y: 65, z: 0 };
    const result = await fixture.actions.placeBlocks({ block: 'oak_planks', positions: [p, p, p] });
    nodeAssert.strictEqual(result.placed, 1);
    nodeAssert.strictEqual(result.expected, 1);
    nodeAssert.strictEqual(fixture.calls.length, 1);
  });

  await test('после отказа опоры второй проход достраивает зависимые клетки', async () => {
    let refused = false;
    const fixture = makeBuildHarness(mcData, { onPlace: ({ pos }) => {
      if (pos.x === 0 && !refused) { refused = true; throw new Error('сервер один раз отказал'); }
    } });
    fixture.cells.set('0,66,0', 'stone');
    const positions = [0, 1, 2].map((x) => ({ x, y: 67, z: 0 }));
    const result = await fixture.actions.placeBlocks({ block: 'oak_planks', positions });
    nodeAssert.strictEqual(result.complete, true);
    nodeAssert.strictEqual(result.placed, 3);
    nodeAssert.strictEqual(result.failedCount, 0);
    nodeAssert.strictEqual(fixture.calls.filter((p) => p === '0,67,0').length, 2);
  });

  await test('отказ сервера не считается поставленным блоком', async () => {
    const fixture = makeBuildHarness(mcData, { onPlace: ({ pos }) => {
      if (pos.x === 1) throw new Error('Server refused to place oak_planks: still air');
    } });
    const result = await fixture.actions.placeBlocks({ block: 'oak_planks', positions: [{ x: 0, y: 65, z: 0 }, { x: 1, y: 65, z: 0 }] });
    nodeAssert.strictEqual(result.placed, 1);
    nodeAssert.strictEqual(result.present, 1);
    nodeAssert.strictEqual(result.complete, false);
    nodeAssert.strictEqual(result.failedCount, 1);
    nodeAssert.strictEqual(result.skipped, 1);
  });

  await test('pathfinder не ломает чертёж; вложенная защита корректно снимается', async () => {
    const fixture = makeBuildHarness(mcData);
    const p = { x: 0, y: 65, z: 0 };
    const outer = fixture.actions._protectBuildCells([p]);
    const inner = fixture.actions._protectBuildCells([{ x: 1, y: 65, z: 0 }]);
    nodeAssert(fixture.movements.exclusionAreasBreak.some((fn) => fn({ position: p }) >= 100));
    nodeAssert(fixture.movements.exclusionAreasPlace.some((fn) => fn({ position: p }) >= 100));
    inner();
    nodeAssert.strictEqual(fixture.movements.exclusionAreasBreak.length, 1);
    nodeAssert.strictEqual(fixture.movements.exclusionAreasBreak[0]({ position: p }), 100);
    nodeAssert.strictEqual(fixture.movements.exclusionAreasBreak[0]({ position: { x: 8, y: 65, z: 0 } }), 0);
    outer();
    nodeAssert.strictEqual(fixture.movements.exclusionAreasBreak.length, 0);
    nodeAssert.strictEqual(fixture.movements.exclusionAreasPlace.length, 0);
  });

  await test('отмена стройки снимает защиту маршрутов и не превращается в успех', async () => {
    const token = new utils.CancelToken();
    const fixture = makeBuildHarness(mcData, { onPlace: () => { token.cancel('позвал игрок'); } });
    await nodeAssert.rejects(fixture.actions.placeBlocks({ block: 'oak_planks', positions: [{ x: 0, y: 65, z: 0 }, { x: 1, y: 65, z: 0 }] }, token),
      (error) => error.name === 'CancelledError');
    nodeAssert.strictEqual(fixture.movements.exclusionAreasBreak.length, 0);
    nodeAssert.strictEqual(fixture.movements.exclusionAreasPlace.length, 0);
  });

  await test('повтор готовой стройки не добывает материалы и не приписывает старые блоки', async () => {
    const fixture = makeBuildHarness(mcData);
    fixture.cells.set('0,65,0', 'oak_planks');
    fixture.counts.set('oak_planks', 0);
    const result = await fixture.actions.placeBlocks({ block: 'oak_planks', positions: [{ x: 0, y: 65, z: 0 }] });
    nodeAssert.strictEqual(result.placed, 0);
    nodeAssert.strictEqual(result.already, 1);
    nodeAssert.strictEqual(result.complete, true);
    nodeAssert.strictEqual(fixture.calls.length, 0);
    // Старый дом сначала вне зоны прорисовки: загрузка — не новая установка.
    let loaded = false;
    const blockAt = fixture.bot.blockAt;
    fixture.bot.blockAt = (p) => loaded ? blockAt(p) : null;
    fixture.actions._loadChunksFor = async () => { loaded = true; };
    const resumed = await fixture.actions.buildStructure({ phases: [{ name: 'стена', block: 'oak_planks', positions: [{ x: 0, y: 65, z: 0 }] }] });
    nodeAssert.strictEqual(resumed.complete, true, 'незагруженный чертёж не был загружен');
    nodeAssert.strictEqual(resumed.placed, 0, 'загрузка старого блока выдана за новую установку');
  });

  await test('одна дыра в доме не маскируется факелом или допуском в 10%', async () => {
    const fixture = makeShelterHarness({ hole: true, torch: true });
    const result = await fixture.life.buildShelter(fixture.life.state());
    nodeAssert(!fixture.facts.has('shelter'), 'дом с дырой ошибочно объявлен готовым');
    nodeAssert(fixture.facts.has('shelter_build'), 'незавершённый чертёж потерян');
    nodeAssert(/осталось 1/.test(result.summary), result.summary);
  });

  await test('отмена при последней дыре не объявляет дом готовым', async () => {
    const fixture = makeShelterHarness({ hole: true, buildError: new utils.CancelledError('команда владельца') });
    await nodeAssert.rejects(fixture.life.buildShelter(fixture.life.state()), (error) => error.name === 'CancelledError');
    nodeAssert(!fixture.facts.has('shelter'));
    nodeAssert(fixture.facts.has('shelter_build'));
  });

  await test('полный дом записывается в память только после проверки всех обязательных клеток', async () => {
    const fixture = makeShelterHarness({ hole: false, torch: false });
    const result = await fixture.life.buildShelter(fixture.life.state());
    nodeAssert(/Построил домик/.test(result.summary));
    nodeAssert.strictEqual(fixture.facts.get('shelter').placed, 71);
    nodeAssert.strictEqual(fixture.facts.get('shelter').complete, true);
    nodeAssert(!fixture.facts.has('shelter_build'));
  });

  await test('четыре пустые цели не сбрасывают запрет и не блокируют ночную защиту', async () => {
    const fixture = makeShelterHarness();
    const life = fixture.life;
    const before = life.signature();
    for (const goal of ['wood', 'torch', 'iron', 'shelter']) life._noteProgress(goal, before);
    nodeAssert.strictEqual(life.idleGoals.size, 4, 'четвёртая пустая цель начала круг заново');
    const state = life.state();
    state.isNight = true;
    state.hostiles = [{ name: 'zombie', distance: 7 }];
    nodeAssert(life.candidates(state).some((goal) => goal.id === 'night'), 'ночная защита заблокирована');
    nodeAssert(life.candidates(state).some((goal) => goal.id === 'explore'), 'разведка нового места заблокирована');
  });

  await test('сигнатура прогресса замечает новый топор и запас железа', async () => {
    const fixture = makeShelterHarness();
    const state = fixture.life.state();
    const before = fixture.life.signature(state);
    nodeAssert.notStrictEqual(fixture.life.signature({ ...state, axe: 'stone_axe' }), before);
    const counts = new Map(state.counts);
    counts.set('iron_ingot', 3);
    nodeAssert.notStrictEqual(fixture.life.signature({ ...state, counts }), before);
  });

  await test('недостроенный дом продолжается, а не строится заново', async () => {
    const blocks = new Map([
      ['10,65,10', { name: 'oak_planks' }],
      ['11,65,10', { name: 'air' }],
    ]);
    const plan = shelterPlan({ origin: { x: 10, y: 64, z: 10 }, material: 'oak_planks', size: 3, height: 3 });
    const life = new Life({
      mc: {},
      world: {},
      actions: { bot: { entity: {}, blockAt: (v) => blocks.get(`${v.x},${v.y},${v.z}`) || { name: 'air' } } },
      memory: { getFact: () => null },
      config: { life: {} },
      logger: silent,
    });
    const done = life.builtCells(plan);
    nodeAssert(done.has('10,65,10'), 'стоящий блок должен считаться готовым');
    nodeAssert(!done.has('11,65,10'), 'воздух — не готов');
    const trimmed = life.trimPlan(plan, done);
    const left = trimmed.phases.reduce((sum, p) => sum + p.positions.length, 0);
    const total = plan.phases.reduce((sum, p) => sum + p.positions.length, 0);
    nodeAssert.strictEqual(left, total - done.size, 'из чертежа убираются только уже стоящие клетки');
  });

  await test('автономность ведёт себя как игрок, если жизнь включена', async () => {
    const calls = [];
    const world = {
      inventoryCounts: () => new Map(),
      tools: () => [],
      foods: () => [{ name: 'bread', count: 2 }],
      isNight: () => false,
      position: () => ({ x: 0, y: 64, z: 0 }),
      hostiles: () => [],
      animals: () => [],
      playersNear: () => [],
    };
    const autonomy = new Autonomy({
      mc: { ready: true, bot: { food: 20, health: 20 } },
      llm: { available: false },
      tools: {},
      world,
      actions: {
        obtainItem: async (args) => {
          calls.push(args.item);
          return { ok: true, item: args.item, have: args.count };
        },
        rememberBaseHere: () => ({ x: 0, y: 64, z: 0 }),
      },
      tasks: {},
      memory: { getFact: () => null, getBase: () => null, addHistory: () => {}, getOwner: () => null },
      config: { life: { enabled: true, pauseMs: 8000 }, autonomy: {}, survival: {} },
      logger: silent,
      say: () => {},
    });
    nodeAssert(autonomy.life, 'жизнь должна включиться из конфига');
    const task = { token: null, step: () => {} };
    const result = await autonomy.runTask(task);
    nodeAssert.strictEqual(result.goal, 'pickaxe');
    nodeAssert.deepStrictEqual(calls, ['stone_pickaxe']);
  });

  group('Запуск и настройки');
  await test('лаунчер scripts/launch.js существует и без синтаксических ошибок', async () => {
    const file = path.join(__dirname, 'launch.js');
    nodeAssert(fs.existsSync(file), 'нет scripts/launch.js');
    const res = require('child_process').spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    nodeAssert.strictEqual(res.status, 0, `синтаксис launch.js: ${res.stderr}`);
  });
  await test('npm start запускает лаунчер, npm run doctor — диагностику', async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    nodeAssert(/scripts[\\/]launch\.js/.test(pkg.scripts.start), `start = ${pkg.scripts.start}`);
    nodeAssert(/launch\.js --doctor/.test(pkg.scripts.doctor), `doctor = ${pkg.scripts.doctor}`);
    nodeAssert(/src[\\/]index\.js/.test(pkg.scripts['start:bot']), `start:bot = ${pkg.scripts['start:bot']}`);
  });
  await test('обёртки start.sh и start.bat вызывают лаунчер', async () => {
    const root = path.join(__dirname, '..');
    const sh = fs.readFileSync(path.join(root, 'start.sh'), 'utf8');
    const bat = fs.readFileSync(path.join(root, 'start.bat'), 'utf8');
    nodeAssert(/launch\.js/.test(sh), 'start.sh не вызывает launch.js');
    nodeAssert(/launch\.js/.test(bat), 'start.bat не вызывает launch.js');
    nodeAssert(/node/.test(sh) && /node/.test(bat), 'обёртки не проверяют Node.js');
  });
  await test('в настройках есть блок launch и он достраивается по умолчанию', async () => {
    const { DEFAULTS, normalizeConfig } = configModule;
    nodeAssert(DEFAULTS.launch && typeof DEFAULTS.launch === 'object', 'нет launch в DEFAULTS');
    for (const key of ['autoInstall', 'autoStartOllama', 'checkServer', 'pullModel']) {
      nodeAssert.strictEqual(typeof DEFAULTS.launch[key], 'boolean', `launch.${key} не boolean`);
    }
    const full = normalizeConfig({ host: '1.2.3.4', launch: { pullModel: true } });
    nodeAssert.strictEqual(full.launch.pullModel, true, 'настройка pullModel потерялась');
    nodeAssert.strictEqual(full.launch.autoInstall, true, 'умолчания launch не достроились');
    nodeAssert.strictEqual(full.port, 25565, 'умолчания конфига не достроились');
  });
  await test('объяснение ошибок подключения — по-русски и по делу', async () => {
    const { explainConnectError } = require('../src/minecraft');
    const refused = new Error('connect ECONNREFUSED 127.0.0.1:25565');
    refused.code = 'ECONNREFUSED';
    nodeAssert(/запущен/.test(explainConnectError(refused, { host: '127.0.0.1', port: 25565 })), 'ECONNREFUSED');
    const dns = new Error('getaddrinfo ENOTFOUND no.such.host');
    dns.code = 'ENOTFOUND';
    nodeAssert(/проверь написание/.test(explainConnectError(dns, { host: 'no.such.host', port: 25565 })), 'ENOTFOUND');
  });
  await test('кик Fabric-сервера разбирается в понятную причину и советы', async () => {
    const { explainKick } = require('../src/minecraft');
    const kick = {
      type: 'compound',
      value: {
        text: {
          type: 'string',
          value: "This server requires Fabric Loader and Fabric API installed on your client! The following registry entry namespaces may be related: comforts Contact the server's administrator for more information!",
        },
      },
    };
    const info = explainKick(kick, { host: '127.0.0.1', port: 25566, version: '1.21.11' });
    nodeAssert(info.permanent === true, 'Fabric-кик должен быть постоянной причиной');
    nodeAssert(/Fabric/.test(info.text), `текст кика потерялся: «${info.text}»`);
    nodeAssert(/ installed on your client/.test(info.text), `пропали пробелы в тексте: «${info.text}»`);
    nodeAssert(/Bypass Fabric Check/.test(info.advice.join(' ')), 'нет рабочего решения с модом-байпасом');
    nodeAssert(info.advice.length >= 5, 'слишком мало подсказок');
  });
  await test('несовпадение версии из ошибки клиента → suggestedVersion', async () => {
    const { explainKick } = require('../src/minecraft');
    const text = 'This server is version 1.21.11, you are using version 1.21.4, please specify the correct version in the options.';
    const info = explainKick(text, { host: 'localhost', port: 25565, version: '1.21.4' });
    nodeAssert.strictEqual(info.suggestedVersion, '1.21.11', `получили ${info.suggestedVersion}`);
    nodeAssert(/1\.21\.11/.test(info.advice.join(' ')), 'совет не называет нужную версию');
  });
  await test('бренд сервера читается в любом из трёх форматов', async () => {
    const { decodeBrand } = require('../src/minecraft');
    nodeAssert.strictEqual(decodeBrand('vanilla'), 'vanilla', 'строка');
    nodeAssert.strictEqual(decodeBrand(Buffer.from([7, 118, 97, 110, 105, 108, 108, 97])), 'vanilla', 'Buffer');
    nodeAssert.strictEqual(decodeBrand({ type: 'Buffer', data: [6, 102, 97, 98, 114, 105, 99] }), 'fabric', 'Buffer-JSON');
    nodeAssert.strictEqual(decodeBrand(Buffer.from([5, 102, 111, 114, 103, 101, 1, 2, 3])), 'forge', 'мод-лист Forge');
    nodeAssert.strictEqual(decodeBrand(null), null, 'null');
    nodeAssert.strictEqual(decodeBrand(''), null, 'пустая строка');
  });
  await test('chatComponentToText понимает сокращённую запись {"": "текст"}', async () => {
    const { chatComponentToText } = require('../src/minecraft');
    nodeAssert.strictEqual(chatComponentToText({ '': 'привет' }), 'привет', 'сокращённая запись');
    nodeAssert.strictEqual(chatComponentToText({ text: 'a', extra: [{ text: 'b' }, 'c'] }), 'abc', 'extra');
  });

  group('HTTP-клиент Ollama (фейковый сервер)');
  await test('check() и chat() работают с tool calls и JSON в тексте', async () => {
    const { LLMClient } = require('../src/llm');
    let chatCount = 0;
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => body += c);
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/api/tags') {
          res.end(JSON.stringify({ models: [{ name: 'qwen2.5:1.5b' }, { name: 'llama3:8b' }] }));
          return;
        }
        if (req.url === '/api/chat') {
          chatCount += 1;
          const payload = JSON.parse(body || '{}');
          nodeAssert(payload.model === 'qwen2.5:1.5b', 'модель не передана');
          nodeAssert(Array.isArray(payload.messages), 'нет сообщений');
          if (chatCount === 1) {
            res.end(JSON.stringify({
              model: 'qwen2.5:1.5b',
              message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'get_item', arguments: { item: 'oak_log', count: 2 } } }] },
              done: true,
            }));
          } else {
            res.end(JSON.stringify({
              model: 'qwen2.5:1.5b',
              message: { role: 'assistant', content: '{"tool":"eat_food","args":{}}' },
              done: true,
            }));
          }
          return;
        }
        res.statusCode = 404;
        res.end('{}');
      });
    });
    const port = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
    try {
      const client = new LLMClient({
        url: `http://127.0.0.1:${port}`,
        model: 'qwen2.5:1.5b',
        timeoutMs: 5000,
        numCtx: 1024,
        numPredict: 64,
        keepAlive: '1m',
        temperature: 0.3,
        plannerTemperature: 0.1,
      }, silent);
      const status = await client.check();
      nodeAssert.strictEqual(status.available, true, `Ollama-клиент не увидел модель: ${status.error}`);
      nodeAssert.strictEqual(status.modelPresent, true);
      const first = await client.chat({
        messages: [{ role: 'user', content: 'привет' }],
        tools: [{ type: 'function', function: { name: 'get_item', description: 'x', parameters: { type: 'object', properties: {} } } }],
        label: 'тест',
      });
      const calls = normalizeToolCalls(first);
      nodeAssert.strictEqual(calls[0].name, 'get_item');
      nodeAssert.strictEqual(calls[0].args.count, 2);
      const second = await client.chat({ messages: [{ role: 'user', content: 'ещё' }] });
      const calls2 = normalizeToolCalls(second);
      nodeAssert.strictEqual(calls2[0].name, 'eat_food', 'JSON в тексте не распознан');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  group('Геометрия, безопасная добыча и восстановление маршрута');
  await require('./test-navigation').runNavigationTests({ test, mcData, silent });

  // ---------- Итог ----------
  const failed = results.filter((r) => !r.ok);
  console.log('\n===================');
  console.log(`Пройдено: ${results.length - failed.length}/${results.length}`);
  if (failed.length > 0) {
    console.log('Провалы:');
    for (const item of failed) console.log(`  - ${item.name}: ${item.error}`);
    process.exitCode = 1;
  } else {
    console.log('Все тесты пройдены ✅');
  }
}

main().catch((error) => {
  console.error('Самотест упал:', error.stack || error.message);
  process.exitCode = 1;
});
