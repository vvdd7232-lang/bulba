'use strict';

const { CancelledError, CancelToken, sanitizeChat, truncate, errorMessage, ruLabel } = require('./utils');
const { normalizeToolCalls, extractReplyText, journalFromDialogue } = require('./llm');
const { buildSystemPrompt, buildTaskContext, buildPlannerPrompt, buildSummaryPrompt } = require('./prompts');
const { interpretFallback, describeFallbackResult, summarizeState, unknownReply, hasProfanity } = require('./fallback');

/**
 * Инструменты, которые НЕ меняют мир: их вызов нельзя считать выполнением задачи.
 * Маленькие модели любят «подумать вслух» через say или посмотреть состояние —
 * после этого нельзя говорить игроку, что работа сделана.
 */
const READ_ONLY_TOOLS = new Set(['get_state', 'find_blocks', 'say', 'remember', 'finish']);

const ACTION_TOOLS = new Set([
  'get_item', 'mine_block', 'place_block', 'go_to', 'give_item', 'equip_item', 'eat_food',
  'attack', 'hunt', 'explore', 'stop',
]);

/** Сложные фразы отдаём модели: несколько дел в одном сообщении и т. п. */
const COMPOUND_RE = /(потом|затем|после этого|и ещё|а также|заодно|сначала|в конце|после чего)/i;

// Фразы, которыми модель «делает вид», что работа идёт — без реальных действий.
const CLAIMS_ACTION = /(нашёл|нашел|нашла|нашло|иду к|уже иду|копаю|рублю|добываю|сейчас добы|почти готово|всё готово|все готово|сделал|сделала|принёс|принес)/i;

/** Первая буква заглавной — подсказки в коде пишутся строчными. */
function capitalize(text) {
  const s = String(text == null ? '' : text);
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

function looksSimple(text) {
  const raw = String(text || '').trim();
  const words = raw.split(/\s+/).filter(Boolean);
  if (words.length > 14) return false;
  if (COMPOUND_RE.test(raw)) return false;
  return true;
}

/**
 * Чистка ответа модели перед отправкой в чат.
 * Отбрасывает дампы состояния, JSON, английские ответы и «я всё сделал» без действий.
 */
function polishReply(text) {
  let out = String(text == null ? '' : text)
    // Блоки кода выкидываем вместе с телом: игроку в чат код не нужен.
    .replace(/```[a-zA-Z]*\s*[\s\S]*?```/g, ' ')
    .replace(/```[\s\S]*$/g, ' ') // незакрытый блок в конце ответа
    .replace(/\s+/g, ' ')
    .trim();
  // Строки-код (coder-модели любят «объяснять» кодом) не показываем игроку.
  if (/\b(def |import |console\.log|print\(|function\s*\w+\s*\(|=>|\{\s*"tool")/.test(out)) {
    const sentences = out
      .split(/(?<=[.!?])\s+/)
      .filter((part) => !/\b(def |import |console\.log|print\(|function\s*\w+\s*\(|=>|\{\s*"tool")/.test(part))
      .map((part) => part.trim())
      .filter(Boolean);
    if (sentences.length > 0) out = sentences.join(' ');
  }
  if (!out) return '';
  // Сырой JSON — игроку такое показывать нельзя.
  if (/[{}]/.test(out) && /"\w+"\s*:/.test(out)) return '';
  // Дамп состояния: «Позиция: … | Ночь | Здоровье: … | В руке: … | Инвентарь: …».
  // Отличаем от нормальной сводки по разделителям «|» (в живой речи их нет).
  const pipes = (out.match(/\|/g) || []).length;
  const dumpWord = /(^|\|\s*)(позиция|position|здоровье|health|в руке|held item|инвентарь|inventory|враги|hostiles|животные|animals|база|base|владелец|owner)\s*:/i;
  if ((pipes >= 2 && dumpWord.test(out)) || /^\s*(позиция|position)\s*:/i.test(out)) return '';
  if (!/[а-яё]/i.test(out)) return '';
  if (out.length > 260) out = `${out.slice(0, 257)}…`;
  return out;
}

/**
 * Agent — цикл «сообщение → анализ ИИ → план → действие → проверка → следующий шаг».
 *
 * Важно: модель НЕ считается источником истины. Любое «я иду/добыл/готово»
 * проверяется по факту вызова инструментов; если действий не было — задача
 * выполняется детерминированным разбором фразы, а не принимается на слово.
 */
class Agent {
  constructor({ llm, tools, world, memory, config, logger, say }) {
    this.llm = llm;
    this.tools = tools;
    this.world = world;
    this.memory = memory;
    this.config = config;
    this.logger = logger;
    this.sayFn = say;
    this._lastSaid = null;
    this.stats = { requests: 0, llmRequests: 0, fallbackRequests: 0, fastPath: 0 };
  }

  _say(text) {
    const clean = sanitizeChat(polishReply(text) || text, 240);
    if (!clean) return;
    const now = Date.now();
    if (this._lastSaid && this._lastSaid.text === clean && now - this._lastSaid.at < 8000) return;
    this._lastSaid = { text: clean, at: now };
    try {
      this.sayFn(clean);
    } catch (error) {
      this.logger.warn('Не смог сказать в чат: %s', error.message);
    }
  }

  /** Текущий инвентарь для разбора «принеси 8 брёвен». */
  _inventoryList() {
    try {
      const snap = this.world.snapshot();
      return Array.isArray(snap.inventory) ? snap.inventory : [];
    } catch {
      return [];
    }
  }

  /**
   * История шагов не должна переполнять контекст: Ollama молча выбрасывает начало
   * промпта, а там правила, таблица «просьба → инструмент» и список инструментов.
   * Поэтому режем и по числу сообщений, и по объёму, и никогда не начинаем с ответа
   * инструмента — иначе модель видит результат без вопроса.
   */
  _trimDialogue(dialogue, maxMessages = 40, maxChars = 5000) {
    const size = () => dialogue.reduce((sum, message) => sum + String(message.content || '').length, 0);
    let total = size();
    while (dialogue.length > 0 && (dialogue.length > maxMessages || total > maxChars)) {
      total -= String(dialogue.shift().content || '').length;
    }
    while (dialogue.length > 0 && dialogue[0].role === 'tool') {
      total -= String(dialogue.shift().content || '').length;
    }
    return dialogue;
  }

  _intent(text, player) {
    return interpretFallback(text, {
      mcData: this.world.mcData,
      player,
      inventory: this._inventoryList(),
    });
  }

  /**
   * Обработка запроса игрока.
   * @param {{text:string, player:string, task:object}} params
   */
  async handleRequest({ text, player, task }) {
    const token = task ? task.token : new CancelToken();
    const cleanup = token.onCancel(() => {
      try {
        Promise.resolve(this.tools.actions.stop('задача отменена')).catch(() => {});
      } catch (_) {
        /* ignore */
      }
    });
    this.stats.requests += 1;
    try {
      this.memory.addHistory('player', player, text);
      let reply = null;
      const intent = this._intent(text, player);

      if (!this.llm.available) {
        await this.llm.ensure(30000);
      }

      // Стройка без координат: модель их выдумывает («поставь блок» → 100 64 -5),
      // поэтому сразу просим координаты, не запуская ИИ-цикл.
      const needsCoords = intent.kind === 'build_nocoords';
      // Быстрый путь: простая и однозначная просьба («добудь дерево», «принеси 8 брёвен»,
      // «иди за мной»). Выполняем сразу и детерминированно — без «болтовни» модели.
      const fast = intent.calls.length > 0 && looksSimple(text);
      if (needsCoords) {
        this.stats.fastPath += 1;
        this.logger.info('Стройка без координат — спрашиваю, куда ставить');
        reply = await this._fallbackRun(text, player, task, token, intent);
      } else if (fast) {
        this.stats.fastPath += 1;
        this.logger.info('Быстрый разбор: %s → %s', intent.kind, intent.calls.map((c) => c.name).join(' → '));
        reply = await this._fallbackRun(text, player, task, token, intent);
      } else if (this.llm.available) {
        this.stats.llmRequests += 1;
        try {
          reply = await this._llmRun(text, player, task, token, intent);
        } catch (error) {
          if (error instanceof CancelledError) throw error;
          this.logger.warn('ИИ-цикл упал: %s', errorMessage(error));
          if (!this.config.fallbackBrain) throw error;
          this._say('Мозг споткнулся, перехожу на простые правила 🥔');
          reply = await this._fallbackRun(text, player, task, token, intent);
        }
      } else if (this.config.fallbackBrain) {
        this.stats.fallbackRequests += 1;
        reply = await this._fallbackRun(text, player, task, token, intent);
      } else {
        reply = 'Мозг (Ollama) недоступен. Запусти `ollama serve` и `ollama pull ' + this.config.ollama.model + '`.';
      }

      let clean = sanitizeChat(polishReply(reply) || 'Не понял задачу. Скажи проще: «добудь 4 бревна», «сделай каменную кирку», «иди за мной».', 240);
      // Мат не повторяем и не смакуем — отвечаем по делу.
      if (clean && hasProfanity(clean)) {
        clean = hasProfanity(text) ? 'Давай без мата — скажи, что сделать 🥔' : 'Не понял. Скажи проще 🥔';
      }
      if (clean) this._say(clean);
      this.memory.addHistory('bot', 'Бульба', clean || '…');
      if (task) task.step(`ответ: ${truncate(clean, 120)}`);
      return { reply: clean };
    } finally {
      cleanup();
    }
  }

  async _makePlan(text, player, task, token) {
    if (!this.llm.available) return null;
    try {
      const state = this.world.compact();
      const resp = await this.llm.chat({
        messages: [
          { role: 'system', content: 'Ты — планировщик задач ИИ-игрока Minecraft. Отвечай ТОЛЬКО валидным JSON.' },
          { role: 'user', content: buildPlannerPrompt({ request: text, player, state, cheatSheet: this.tools.cheatSheet() }) },
        ],
        format: 'json',
        temperature: this.config.ollama.plannerTemperature,
        numPredict: 340,
        label: 'план',
      });
      token.throwIfCancelled();
      const parsed = require('./utils').parseJsonLoose(resp.content);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const steps = Array.isArray(parsed.steps) ? parsed.steps.slice(0, 6) : [];
      const plan = {
        goal: String(parsed.goal || text).slice(0, 200),
        steps,
        needs: Array.isArray(parsed.needs) ? parsed.needs.slice(0, 6).map(String) : [],
        possible: parsed.possible !== false,
        reason: parsed.reason ? String(parsed.reason).slice(0, 300) : null,
      };
      this.logger.info('План ИИ: %s', plan.goal);
      if (task) task.step(`план: ${plan.goal}`);
      return plan;
    } catch (error) {
      if (error instanceof CancelledError) throw error;
      this.logger.warn('Не удалось составить план: %s', errorMessage(error));
      return null;
    }
  }

  async _llmRun(text, player, task, token, intent = null) {
    const cfg = this.config.agent;
    const plan = await this._makePlan(text, player, task, token);
    if (task) task.plan = plan;

    const base = [
      {
        role: 'system',
        content: buildSystemPrompt({
          memory: this.memory,
          cheatSheet: this.tools.cheatSheet(),
          toolTable: this.tools.toolTable(),
          model: this.config.ollama.model,
        }),
      },
      {
        role: 'system',
        content: buildTaskContext({
          task,
          plan,
          player,
          request: text,
          attempt: task ? task.attempt : 1,
          lastError: task ? task.error : null,
        }),
      },
      { role: 'user', content: `${player}: ${text}` },
    ];
    const dialogue = [];
    this.tools.reset();
    let reply = null;
    let toolCalls = 0;
    let realActions = 0;
    let successfulActions = 0;
    let lastFailure = null;
    // Одинаковые вызовы с одинаковым провалом: модель зацикливается, а бот
    // долбит сервер одним и тем же place_block по 20 раз.
    const attemptsBySignature = new Map();
    let repeats = 0;
    let stalled = false;
    let lastCall = null;
    let lastSuccess = null;

    for (let step = 0; step < cfg.maxSteps; step += 1) {
      token.throwIfCancelled();
      const stateMessage = { role: 'system', content: `СОСТОЯНИЕ: ${this.world.compact({ task: task ? task.describe() : null })}` };
      const response = await this.llm.chat({
        messages: [...base, ...dialogue, stateMessage],
        tools: this.tools.ollamaTools(),
        temperature: this.config.ollama.temperature,
        label: 'решение',
      });
      token.throwIfCancelled();

      const calls = normalizeToolCalls(response);
      if (calls.length === 0) {
        reply = extractReplyText(response);
        break;
      }

      dialogue.push({
        role: 'assistant',
        content: String(response.content || ''),
        tool_calls: calls.map((c) => ({ function: { name: c.name, arguments: c.args } })),
      });

      for (const call of calls.slice(0, cfg.maxToolCallsPerStep)) {
        token.throwIfCancelled();
        // Выдуманные имена инструментов — не выполняем и говорим об этом модели.
        if (!this.tools.has(call.name)) {
          dialogue.push({
            role: 'tool',
            tool_name: call.name,
            content: JSON.stringify({ ok: false, error: `инструмента «${call.name}» нет, используй: ${ACTION_TOOLS.size ? this.tools.names().join(', ') : ''}` }),
          });
          continue;
        }
        const signature = `${call.name}:${JSON.stringify(call.args || {})}`;
        const attempt = attemptsBySignature.get(signature);
        // Провальный вызов не повторяем совсем; удачный — не больше трёх раз
        // (добыть ещё, атаковать ещё раз — нормально, а «go_to» по кругу — нет).
        if (attempt && (attempt.failed || attempt.count >= 3)) {
          repeats += 1;
          this.logger.warn('Модель повторяет один и тот же вызов (%s) — не выполняю', call.name);
          if (task) task.step(`повтор ${call.name} пропущен`);
          dialogue.push({
            role: 'tool',
            tool_name: call.name,
            content: JSON.stringify({
              ok: false,
              repeated: true,
              error: attempt.failed
                ? `этот вызов уже провалился: ${truncate(attempt.error || 'та же ошибка', 200)}`
                : 'ты уже сделал это — повторять не нужно',
              hint: 'не повторяй его с теми же аргументами — поменяй координаты/параметры или честно скажи игроку, что не получилось',
            }),
          });
          if (repeats >= 2) {
            stalled = true;
            break;
          }
          continue;
        }
        this.logger.info('ИИ → %s %s', call.name, truncate(JSON.stringify(call.args), 180));
        if (task) task.step(`${call.name}(${truncate(JSON.stringify(call.args), 100)})`);
        const result = await this.tools.execute(call.name, call.args, {
          token,
          player,
          task,
          actions: this.tools.actions,
          say: (t) => this._say(t),
        });
        toolCalls += 1;
        attemptsBySignature.set(signature, {
          count: (attempt ? attempt.count : 0) + 1,
          failed: result.ok === false,
          error: result.ok === false ? result.error : null,
        });
        if (!READ_ONLY_TOOLS.has(call.name)) {
          realActions += 1;
          lastCall = call;
          if (result.ok === false) {
            lastFailure = result;
          } else {
            successfulActions += 1;
            lastSuccess = result;
          }
        }
        if (task) task.step(`${call.name}: ${result.ok === false ? `ошибка — ${result.error}` : 'ок'}`);
        dialogue.push({
          role: 'tool',
          tool_name: call.name,
          content: truncate(JSON.stringify(result), 1100),
        });
        if (this.tools.finished) {
          reply = this.tools.finished.summary;
          break;
        }
      }
      if (reply) break;
      if (stalled) {
        this.logger.warn('Модель зациклилась — прекращаю вызовы и отвечаю по факту');
        break;
      }
      if (toolCalls >= cfg.maxToolCalls) {
        this.logger.warn('Лимит инструментов исчерпан (%d)', toolCalls);
        reply = await this._summarize(text, player, dialogue, token);
        break;
      }
      this._trimDialogue(dialogue, cfg.stateHistoryLimit, cfg.historyCharBudget);
    }

    // Модель зациклилась: итог берём из реального результата, а не из её слов.
    if (stalled && !reply) reply = this._doneReply(lastCall, lastSuccess);

    if (!reply && dialogue.length > 0) {
      reply = await this._summarize(text, player, dialogue, token);
    }

    // Действия были, но ни одно не удалось, а модель уже пишет «поставил»/«готово».
    // Слова модели за успех не считаем: отвечаем по последней ошибке.
    if (realActions > 0 && successfulActions === 0) {
      const honest = this._failureReply(lastFailure);
      this.logger.info('Ни одно действие не удалось — говорю честно: %s', truncate(honest, 160));
      this._say(honest);
      if (task) task.step(`итог: не получилось — ${honest}`);
      return honest;
    }

    // Модель ничего не сделала — только поговорила («Идём к деревьям», «Дерево найдено»).
    // Такое нельзя выдавать за работу: выполняем задачу детерминированно.
    if (realActions === 0) {
      const fallbackIntent = intent || this._intent(text, player);
      if (fallbackIntent.calls.length > 0) {
        this.logger.info('Модель не вызвала инструментов — выполняю задачу сам (%s)', fallbackIntent.kind);
        return this._fallbackRun(text, player, task, token, fallbackIntent);
      }
      this.logger.info('Модель не вызвала инструментов и задача непонятна — отвечаю честно');
      // «Я нашёл много дерева поблизости» без единого действия — это враньё, не показываем.
      const honest = polishReply(reply);
      return (honest && !CLAIMS_ACTION.test(honest) ? honest : '') || unknownReply({ llmAvailable: this.llm.available });
    }

    return polishReply(reply) || null;
  }

  /** Короткий ответ по факту выполненного действия (когда модель зациклилась). */
  _doneReply(call, result) {
    if (!call || !result) return null;
    switch (call.name) {
      case 'go_to':
        return result.following ? `Иду за ${result.following} 🥔` : 'Пришёл 🥔';
      case 'place_block':
        return describeFallbackResult(call, { ...result, block: result.block || call.args.block }, { kind: 'build' });
      case 'mine_block':
        return `Накопал ${ruLabel(result.block || call.args.block)} ×${result.mined || 0} 🥔`;
      case 'get_item':
        return `Готово: ${ruLabel(result.item || call.args.item)} ×${result.have || 1} 🥔`;
      case 'give_item':
        return `Держи ${ruLabel(result.item || call.args.item)} ×${result.tossed || 1} 🥔`;
      case 'eat_food':
        return 'Поел 🥔';
      case 'hunt':
        return 'Поохотился 🍖';
      case 'explore':
        return 'Сходил на разведку 🥔';
      case 'attack':
        return 'Отбился 🥔';
      default:
        return 'Сделал 🥔';
    }
  }

  /** Ответ игроку, когда ни одно действие не удалось: причина + подсказка. */
  _failureReply(failure) {
    if (!failure) return 'Ничего не получилось — причину не знаю. Скажи задачу иначе 🥔';
    const why = truncate(String(failure.error || 'не получилось'), 180).replace(/[.\s]+$/, '');
    const hint = failure.hint ? ` ${capitalize(truncate(String(failure.hint), 140).replace(/[.\s]+$/, ''))}.` : '';
    return `Не получилось: ${why}.${hint}`.trim();
  }

  async _summarize(text, player, dialogue, token) {
    if (!this.llm.available) return null;
    try {
      const journal = journalFromDialogue(dialogue);
      const response = await this.llm.chat({
        messages: [
          { role: 'system', content: 'Ты — Бульба. Пиши только короткий ответ игроку по-русски, без markdown и без JSON.' },
          { role: 'user', content: buildSummaryPrompt({ journal, request: text, player }) },
        ],
        temperature: 0.4,
        numPredict: 160,
        label: 'итог',
      });
      token.throwIfCancelled();
      return polishReply(extractReplyText(response)) || null;
    } catch (error) {
      if (error instanceof CancelledError) throw error;
      this.logger.warn('Не удалось подвести итог: %s', error.message);
      return null;
    }
  }

  async _fallbackRun(text, player, task, token, preparedIntent = null) {
    const intent = preparedIntent || this._intent(text, player);
    if (!intent.calls.length) {
      // Некоторые просьбы нельзя выполнить без уточнения («построй дом») — у них
      // готовый ответ, чтобы не молчать общими словами.
      const reply = intent.reply || unknownReply({ llmAvailable: this.llm.available });
      this._say(reply);
      return reply;
    }
    let lastCall = null;
    let lastResult = null;
    for (const call of intent.calls.slice(0, 3)) {
      token.throwIfCancelled();
      lastCall = call;
      this.logger.info('Простое исполнение → %s %s', call.name, truncate(JSON.stringify(call.args), 160));
      if (task) task.step(`${call.name}(${truncate(JSON.stringify(call.args), 100)})`);
      lastResult = await this.tools.execute(call.name, call.args, {
        token,
        player,
        task,
        actions: this.tools.actions,
        say: (t) => this._say(t),
      });
      if (lastResult && lastResult.ok === false) break;
    }
    const reply = describeFallbackResult(lastCall, lastResult, intent, { llmAvailable: this.llm.available });
    this._say(reply);
    return reply;
  }

  /** Запасной вариант, когда LLM выключена: короткий статус для автономности. */
  helloText() {
    const owner = this.memory.getOwner();
    return `Я Бульба 🥔 ${owner ? `слушаюсь ${owner.name}.` : ''} ${this.llm.available ? 'Мозг на Ollama на связи.' : 'Пока работаю на простых правилах (Ollama недоступна).'}`;
  }
}

module.exports = { Agent, polishReply, looksSimple, READ_ONLY_TOOLS, ACTION_TOOLS };
