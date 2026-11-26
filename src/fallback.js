'use strict';

/**
 * Аварийный режим: если Ollama недоступна, Бульба не «умирает», а понимает
 * простые намерения по ключевым словам и всё равно выполняет цепочки через
 * тот же планировщик. Это деградация, а не основной мозг.
 */

const { resolveItemName, resolveBlockName, ruLabel, errorMessage } = require('./utils');

const NUMBER_WORDS = {
  один: 1,
  одну: 1,
  одна: 1,
  два: 2,
  две: 2,
  три: 3,
  четыре: 4,
  пять: 5,
  шесть: 6,
  семь: 7,
  восемь: 8,
  девять: 9,
  десять: 10,
  пару: 2,
  несколько: 3,
  немного: 4,
};

function extractCount(text) {
  const digits = text.match(/\d{1,3}/);
  if (digits) return Math.max(1, Math.min(Number(digits[0]), 128));
  for (const [word, value] of Object.entries(NUMBER_WORDS)) {
    if (new RegExp(`(^|[^а-яa-z])${word}([^а-яa-z]|$)`, 'i').test(text)) return value;
  }
  return null;
}

/** Ищем самый длинный фрагмент фразы, который похож на предмет. */
function extractItem(text, mcData) {
  const words = text
    .toLowerCase()
    .replace(/ё/g, 'е')
    .split(/[^a-zа-я0-9_]+/i)
    .filter(Boolean);
  for (let size = 4; size >= 1; size -= 1) {
    for (let i = 0; i + size <= words.length; i += 1) {
      const phrase = words.slice(i, i + size).join('_');
      const item = resolveItemName(phrase, mcData);
      if (item) return item;
    }
  }
  return null;
}

function extractBlock(text, mcData) {
  const words = text
    .toLowerCase()
    .replace(/ё/g, 'е')
    .split(/[^a-zа-я0-9_]+/i)
    .filter(Boolean);
  for (let size = 4; size >= 1; size -= 1) {
    for (let i = 0; i + size <= words.length; i += 1) {
      const phrase = words.slice(i, i + size).join('_');
      const block = resolveBlockName(phrase, mcData);
      if (block) return block;
    }
  }
  return null;
}

const MINING_VERBS = ['копай', 'добудь', 'добуть', 'добудешь', 'накопай', 'накопать', 'ломай', 'сломай', 'нарежь', 'сруби', 'руби', 'покопай', 'копать', 'mine'];
const MINING_RE = /(добуд|добут|накоп|скоп|сруб|наруб|\bруби|копа|ломал|слом|нареж|добы)/i;
const CRAFT_VERBS = ['сделай', 'скрафти', 'смастери', 'изготовь', 'создай', 'собери', 'приготовь', 'нужна', 'нужен', 'нужно', 'хочу', 'get'];
const GIVE_VERBS = ['дай', 'принеси', 'отдай', 'передай', 'подкинь'];
const EAT_WORDS = ['поешь', 'поесть', 'перекуси', 'голоден', 'голодаю', 'проголодался'];
const EAT_RE = /(^|[^а-яa-z])(ешь|съешь|голод)([^а-яa-z]|$)/i;
const HUNT_WORDS = ['поохоть', 'охоться', 'на охоту', 'мяса', 'мяса нет', 'разживись едой'];
const ATTACK_WORDS = ['атакуй', 'убей', 'отбейся', 'защити', 'дерись', 'защищайся', 'attack'];
const EXPLORE_WORDS = ['исследуй', 'разведай', 'погуляй', 'пойди погуляй', 'explore'];
const STATUS_WORDS = ['статус', 'где ты', 'что делаешь', 'как дела', 'ты тут', 'инвентарь', 'state', 'чего делаешь'];
const GREETING_WORDS = ['привет', 'здравствуй', 'хай', 'hello', 'приветствую'];
const STOP_WORDS = ['отмен', 'стоп', 'стой', 'замри', 'хватит', 'stop', 'cancel'];
const FOLLOW_WORDS = ['иди за мной', 'за мной'];
const FOLLOW_RE = /(^|[^а-яa-z])(следуй|follow)([^а-яa-z]|$)/i;
const COME_WORDS = ['подойди', 'иди сюда', 'ко мне', 'приди', 'come'];

// Строительство: «поставь блок», «построй стену от … до …», «заполни».
const BUILD_VERBS = ['постав', 'постро', 'строй', 'возвед', 'заполн', 'пролож', 'сложи'];
const BUILD_RE = /(^|[^а-яa-z])(постав|постро|строй|возвед|заполн|пролож|сложи)([^а-яa-z]|$)/i;
// Слова, которые не должны попасть в «блок»: «поставь печь», «поставь верстак» — это не стройка.
const BUILD_BLOCK_DEFAULT = 'cobblestone';

/** Все тройки координат из фразы: «на 100 64 -5», «100,64,-5», «от 100 64 -5 до 104 66 -5». */
function extractCoords(text) {
  const out = [];
  const re = /(-?\d{1,6})\s*[ ,;]\s*(-?\d{1,6})\s*[ ,;]\s*(-?\d{1,6})/g;
  let match;
  while ((match = re.exec(String(text || ''))) !== null) {
    out.push({ x: Number(match[1]), y: Number(match[2]), z: Number(match[3]) });
  }
  return out;
}

function coordsToString(pos) {
  return `${pos.x} ${pos.y} ${pos.z}`;
}

// «убей корову» — это охота, а не бой: животных ищем через hunt, мобов — через attack.
const ANIMAL_WORDS = {
  cow: ['коров', 'бык', 'бычок'],
  pig: ['свинь', 'поросён', 'поросен'],
  chicken: ['кур', 'петух', 'цыплён', 'цыплен'],
  sheep: ['овц', 'овец', 'баран'],
  rabbit: ['кролик', 'зайц', 'заяц'],
};
const MONSTER_WORDS = ['зомби', 'скелет', 'крипер', 'паук', 'эндермен', 'моб', 'нежить', 'враг', 'монстр'];
const MAT_WORDS = ['бля', 'хуй', 'хуё', 'пизд', 'ебат', 'ебал', 'ебан', 'нахуй', 'сука', 'долбоёб', 'долбоеб', 'мудак'];
const MANY_WORDS = ['много', 'побольше', 'поболее', 'кучу', 'куча', 'дофига', 'побольше'];

/** Какое животное просят добыть (или null). */
function extractAnimal(text) {
  for (const [animal, words] of Object.entries(ANIMAL_WORDS)) {
    if (words.some((w) => text.includes(w))) return animal;
  }
  return null;
}

/** Есть ли в сообщении мат (тогда не повторяем его в ответе). */
function hasProfanity(text) {
  return MAT_WORDS.some((w) => text.includes(w));
}

function hasWord(text, words) {
  return words.some((w) => text.includes(w));
}

/**
 * Понимает простое намерение. Возвращает { calls:[{name,args}], kind, item }.
 */
function interpretFallback(text, { mcData, player, inventory = null }) {
  const raw = String(text || '');
  const norm = raw.toLowerCase().replace(/ё/g, 'е');
  let count = extractCount(norm);
  // «добудь много дерева / дофига камня» — без числа: берём разумную партию
  if (!count && MANY_WORDS.some((w) => norm.includes(w))) count = 8;
  let item = extractItem(norm, mcData);
  // при добыче «железо/золото» логичнее руда, а не слитки
  let block = extractBlock(norm, mcData);
  if (block === 'coal_ore' && item === 'coal') block = 'coal_ore';
  // «дерево / брёвна / дрова» без уточнения породы — это дуб.
  if (!item && /дерев|брев|дров/.test(norm)) item = 'oak_log';
  if (!block && /дерев|брев|дров/.test(norm)) block = 'oak_log';

  if (hasWord(norm, STOP_WORDS)) return { calls: [{ name: 'stop', args: {} }], kind: 'stop' };
  if (hasWord(norm, EXPLORE_WORDS)) {
    return { calls: [{ name: 'explore', args: { distance: count ? Math.min(count * 8, 160) : 32 } }], kind: 'explore' };
  }
  if (FOLLOW_RE.test(norm) || hasWord(norm, FOLLOW_WORDS)) {
    return { calls: [{ name: 'go_to', args: { player, follow: true, distance: 2 } }], kind: 'follow' };
  }
  if (hasWord(norm, COME_WORDS)) {
    return { calls: [{ name: 'go_to', args: { player, distance: 2 } }], kind: 'come' };
  }
  if (BUILD_RE.test(norm) || hasWord(norm, BUILD_VERBS)) {
    const coords = extractCoords(norm);
    // «поставь печь / верстак» — это не стройка по координатам, а обычный крафт-плейс.
    const notBuild = item === 'furnace' || item === 'crafting_table' || item === 'torch' || item === 'chest';
    if (coords.length > 0 || !notBuild) {
      const material = block || item || BUILD_BLOCK_DEFAULT;
      if (coords.length === 0) {
        // Координат нет — не выдумываем и не строим «как получится», а сразу говорим, как надо.
        return {
          calls: [],
          kind: 'build_nocoords',
          reply:
            'Строю по координатам: «поставь 3 камня на 100 64 -5» ' +
            'или «построй стену от 100 64 -5 до 104 66 -5». Скажи, откуда и докуда 🥔',
        };
      }
      if (coords.length >= 2) {
        return {
          calls: [
            {
              name: 'place_block',
              args: { block: material, from: coordsToString(coords[0]), to: coordsToString(coords[1]) },
            },
          ],
          kind: 'build',
          block: material,
        };
      }
      // «поставь 3 булыжника на X Y Z» — одна точка плюс количество: ставим
      // линию из трёх блоков от этой точки (свободное направление выберет действие).
      const howMany = Math.max(1, Math.min(Number(count) || 1, 128));
      const args = { block: material, x: coords[0].x, y: coords[0].y, z: coords[0].z };
      if (howMany > 1) args.count = howMany;
      return { calls: [{ name: 'place_block', args }], kind: 'build', block: material, count: howMany };
    }
  }
  if (EAT_RE.test(norm) || hasWord(norm, EAT_WORDS)) return { calls: [{ name: 'eat_food', args: {} }], kind: 'eat' };
  const animal = extractAnimal(norm);
  const wantsHunt = hasWord(norm, HUNT_WORDS) || (animal && hasWord(norm, ATTACK_WORDS));

  if (wantsHunt) {
    const args = { count: count || 1 };
    if (animal) args.animal = animal;
    return { calls: [{ name: 'hunt', args }], kind: 'hunt', animal: animal || undefined };
  }
  if (hasWord(norm, ATTACK_WORDS)) {
    const monster = MONSTER_WORDS.find((w) => norm.includes(w));
    return { calls: [{ name: 'attack', args: {} }], kind: 'attack', monster: monster || undefined };
  }
  if (norm.includes('запомни')) {
    const isBase = norm.includes('баз') || norm.includes('дом') || norm.includes('здесь');
    return {
      calls: [{ name: 'remember', args: isBase ? { key: 'base' } : { key: `заметка_${Date.now() % 100000}`, value: raw.slice(0, 300) } }],
      kind: 'remember',
    };
  }
  if (hasWord(norm, STATUS_WORDS)) return { calls: [{ name: 'get_state', args: {} }], kind: 'state' };

  const miningVerb = hasWord(norm, MINING_VERBS) || MINING_RE.test(norm);
  const craftVerb = hasWord(norm, CRAFT_VERBS);
  const giveVerb = hasWord(norm, GIVE_VERBS);

  if (giveVerb && (item || block)) {
    const target = item || block;
    const need = count || 1;
    const calls = [];
    // «принеси 8 брёвен», когда в кармане пусто: сначала добываем, потом отдаём.
    if (Array.isArray(inventory)) {
      const have = inventory
        .filter((entry) => entry && entry.name === target)
        .reduce((sum, entry) => sum + (Number(entry.count) || 0), 0);
      if (have < need) calls.push({ name: 'get_item', args: { item: target, count: need - have } });
    }
    calls.push({ name: 'give_item', args: { item: target, count: need, player } });
    return { calls, kind: 'give', item: target };
  }
  if (miningVerb && block) {
    return { calls: [{ name: 'mine_block', args: { block, count: count || 1 } }], kind: 'mine', item: block };
  }
  if (craftVerb && item) {
    return { calls: [{ name: 'get_item', args: { item, count: count || 1 } }], kind: 'craft', item };
  }
  if (item && !miningVerb) {
    return { calls: [{ name: 'get_item', args: { item, count: count || 1 } }], kind: 'craft', item };
  }
  if (block) {
    return { calls: [{ name: 'mine_block', args: { block, count: count || 1 } }], kind: 'mine', item: block };
  }

  // Приветствие — только если в фразе нет просьбы что-то сделать.
  if (hasWord(norm, GREETING_WORDS)) return { calls: [{ name: 'get_state', args: {} }], kind: 'greet' };

  return {
    calls: [],
    kind: 'unknown',
  };
}

function summarizeState(result) {
  if (!result || result.connected === false) return 'Я пока не в игре — не могу посмотреть состояние.';
  const inv = (result.inventory || [])
    .slice(0, 6)
    .map((i) => `${ruLabel(i.name)}×${i.count}`)
    .join(', ');
  return (
    `Я на (${result.position?.x}, ${result.position?.y}, ${result.position?.z}), ` +
    `hp ${result.health}/20, еда ${result.food}/20. ` +
    `В инвентаре: ${inv || 'пусто'}.`
  );
}

function describeFallbackResult(call, result, intent, options = {}) {
  // Про «мозг выключен» пишем, только если он правда выключен: быстрые правила
  // включаются и тогда, когда Ollama на связи (простую просьбу незачем гонять через модель).
  const llmOff = options.llmAvailable === false;
  if (!call) return 'Не понял задачу. Скажи проще: «добудь 3 бревна», «сделай каменную кирку», «иди за мной».';
  if (result && result.cancelled) return 'Остановился 🛑';
  const failed = result && result.ok === false;
  if (failed) {
    const rawHint = String(result.hint || '').replace(/[.\s]+$/, '');
    const hint = rawHint ? ` ${rawHint[0].toUpperCase()}${rawHint.slice(1)}.` : '';
    const why = result.error || (result.cancelled ? 'задача отменена' : 'не получилось, причину не знаю');
    return `Не получилось: ${why}.${hint}${llmOff ? ' (мозг на Ollama выключен, работаю по простым правилам)' : ''}`;
  }
  switch (intent.kind) {
    case 'stop':
      return 'Стою 🛑';
    case 'follow':
      return 'Иду за тобой 🥔';
    case 'come':
      return 'Я тут!';
    case 'eat':
      return result.note || `Поел, еда ${result.food}/20`;
    case 'hunt': {
      const got = (result.received || []).map((r) => `${ruLabel(r.name)}×${r.count}`).join(', ');
      return got ? `Наохотился: ${got}` : result.note || 'Никого не поймал';
    }
    case 'attack':
      return result.defeated ? `Отбился от ${result.defeated}` : result.note || 'Врагов рядом нет';
    case 'explore': {
      const found = Object.keys(result.discovered || {});
      return `Сходил на разведку: ${result.travelled} блоков${found.length ? `, вижу ${found.map((f) => ruLabel(f)).join(', ')}` : ''}`;
    }
    case 'give':
      return `Держи: ${ruLabel(result.item)} ×${result.tossed}`;
    case 'craft':
      return `Готово: ${ruLabel(result.item)} ×${result.have} в инвентаре 🥔`;
    case 'mine': {
      // честно рассказываем, что именно попало в рюкзак (из руды падает сырьё, а не блок)
      const got = (result.received || []).map((r) => `${ruLabel(r.name)} ×${r.count}`).join(', ');
      return got ? `Добыл: ${got}` : `Добыл: ${ruLabel(result.block)} ×${result.mined}`;
    }
    case 'remember':
      return result.note || 'Запомнил';
    case 'build': {
      if (!result.placed) {
        if (result.already) return 'Там уже стоят такие блоки — ничего не менял 🥔';
        if (result.occupied) return `Там уже стоят другие блоки (${result.occupied} шт.) — их не трогаю 🥔`;
        return 'Не смог поставить блоки в эти координаты';
      }
      const skipped = Number(result.skipped) || 0;
      return `Поставил ${ruLabel(result.block)} ×${result.placed}${skipped ? `, ${skipped} клеток пропустил` : ''} 🥔`;
    }
    case 'build_nocoords':
      return 'Строю только по координатам — скажи, куда ставить блоки 🥔';
    case 'greet':
      return 'Привет! Я Бульба 🥔 Скажи, что нужно: «добудь 4 бревна», «сделай каменную кирку», «иди за мной».';
    case 'state':
      return summarizeState(result);
    default:
      return 'Готово';
  }
}

/**
 * Это вопрос «где ты / что делаешь / как дела»? Такой вопрос не должен стоять
 * в очереди за добычей: игрок ждёт ответа сразу.
 */
function isStatusQuestion(text) {
  const norm = String(text || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .trim();
  if (!norm) return false;
  return hasWord(norm, STATUS_WORDS);
}

function unknownReply(options = {}) {
  if (options.llmAvailable !== false) {
    return (
      'Не понял просьбу 🥔 Скажи проще: «добудь 4 бревна», «сделай каменную кирку», ' +
      '«дай мне 5 досок», «иди за мной», «поешь», «поохоться», «исследуй мир», «запомни базу».'
    );
  }
  return (
    'Мозг на Ollama сейчас недоступен, поэтому понимаю только простые просьбы: ' +
    '«добудь 3 бревна», «сделай каменную кирку», «дай мне 5 досок», «иди за мной», ' +
    '«поешь», «поохоться», «исследуй мир», «запомни базу». ' +
    'Запусти `ollama serve` — и я снова буду думать сам.'
  );
}

module.exports = {
  extractAnimal,
  hasProfanity,
  interpretFallback,
  describeFallbackResult,
  isStatusQuestion,
  summarizeState,
  unknownReply,
  extractItem,
  extractBlock,
  extractCount,
  extractCoords,
  errorMessage,
};
