'use strict';

/**
 * `npm run prompt` — показать, что именно видит модель.
 *
 * Зачем: промпт — это часть поведения бота, и его нужно уметь посмотреть глазами,
 * не запуская сервер. Скрипт печатает все четыре промпта (системный, планировщика,
 * свободного режима, итога), их размер в символах и примерную длину в токенах,
 * а также проверяет, что в тексте есть все инструменты.
 *
 * Запуск: npm run prompt            (все промпты)
 *         npm run prompt -- --short  (только размеры)
 */

const path = require('path');
const { Memory } = require('../src/memory');
const { Tools } = require('../src/tools');
const {
  buildSystemPrompt,
  buildTaskContext,
  buildPlannerPrompt,
  buildIdlePrompt,
  buildSummaryPrompt,
} = require('../src/prompts');

const ROOT = path.resolve(__dirname, '..');

// Русский текст в токенайзере qwen ≈ 2.5–3 символа на токен; берём осторожные 2.5.
const CHARS_PER_TOKEN = 2.5;

function approxTokens(text) {
  return Math.round(text.length / CHARS_PER_TOKEN);
}

function box(title, text, short) {
  console.log(`\n┏━ ${title} — ${text.length} символов ≈ ${approxTokens(text)} токенов`);
  if (short) return;
  console.log('┃');
  for (const line of text.split('\n')) console.log(`┃ ${line}`);
  console.log('┗━');
}

function main() {
  const short = process.argv.includes('--short');

  const memory = new Memory(path.join(ROOT, 'data', 'memory.json'));
  memory.load();
  const tools = new Tools({});

  const system = buildSystemPrompt({
    memory,
    cheatSheet: tools.cheatSheet(),
    toolTable: tools.toolTable(),
  });
  const systemAutonomy = buildSystemPrompt({
    memory,
    cheatSheet: tools.cheatSheet({ autonomy: true }),
    toolTable: tools.toolTable({ autonomy: true }),
    autonomy: true,
  });
  const task = buildTaskContext({
    task: { id: 'task_1', attempt: 1 },
    plan: {
      goal: 'сделать каменную кирку',
      steps: [{ text: 'нарубить дерева', tool: 'mine_block' }, { text: 'скрафтить кирку', tool: 'get_item' }],
      needs: ['oak_log', 'cobblestone'],
      possible: true,
    },
    player: 'roman228',
    request: 'сделай мне каменную кирку, пожалуйста',
  });
  const planner = buildPlannerPrompt({
    request: 'сделай мне каменную кирку, пожалуйста',
    player: 'roman228',
    state: 'позиция (10,64,-4) overworld, день | hp 20/20, еда 18/20 | инвентарь: oak_log×3, stick×2',
    cheatSheet: tools.cheatSheet(),
  });
  const idle = buildIdlePrompt({
    state: 'позиция (10,64,-4) overworld, день | hp 20/20, еда 11/20 | инвентарь: пусто',
    cheatSheet: tools.cheatSheet({ autonomy: true }),
    owner: 'roman228',
  });
  const summary = buildSummaryPrompt({
    journal: 'get_item({"item":"stone_pickaxe"}) → {"ok":true,"have":1}\nfinish → ok',
    request: 'сделай каменную кирку',
    player: 'roman228',
  });

  console.log('BULBA AI — что видит модель');
  console.log('='.repeat(64));

  box('Системный промпт (обычный режим)', system, short);
  box('Системный промпт (свободный режим)', systemAutonomy, short);
  box('Контекст задачи', task, short);
  box('Планировщик', planner, short);
  box('Свободный режим (выбор действия)', idle, short);
  box('Итог для игрока', summary, short);

  // Проверки: все инструменты упомянуты, ничего не забыли.
  const problems = [];
  for (const name of tools.names()) {
    if (!system.includes(`${name}(`)) problems.push(`в системном промпте нет инструмента ${name}`);
  }
  if (system.length > 6000) problems.push(`системный промпт длинноват: ${system.length} символов (цель ≤ 6000)`);
  if (!/finish/.test(system)) problems.push('в промпте нет finish');
  if (!/по-русски/.test(system)) problems.push('в промпте не сказано, на каком языке отвечать');

  const total = system.length + task.length + approxTokens('') * 0; // системный + контекст уходят в каждый вызов
  console.log('\nИтого в вызове модели (системный + контекст задачи): %d символов ≈ %d токенов', system.length + task.length, approxTokens(system) + approxTokens(task));
  console.log('Плюс состояние (~200 токенов), история и схема инструментов (Ollama считает её тоже).');
  console.log('Лимит num_ctx в config.json: %d токенов.', require(path.join(ROOT, 'config.json')).ollama.numCtx);

  if (problems.length === 0) {
    console.log('\n✅ Промпт на месте: все %d инструментов упомянуты, размер в норме.', tools.names().length);
  } else {
    console.log('\n⚠️ Проблемы:');
    for (const p of problems) console.log('  - %s', p);
    process.exitCode = 1;
  }
  process.stdout.write('');
}

main();
