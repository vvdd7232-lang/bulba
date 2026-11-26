'use strict';

const { Ollama } = require('ollama');
const { withTimeout, parseJsonLoose, truncate, errorMessage, sanitizeChat } = require('./utils');

/** Клиент Ollama + нормализация tool calls (включая текстовый JSON от маленьких моделей). */
class LLMClient {
  constructor(config, logger) {
    this.config = config;
    this.logger = logger;
    this.client = new Ollama({ host: config.url });
    this.serverUp = null;
    this.available = null;
    this.modelPresent = null;
    this.models = [];
    this.lastError = null;
    this._lastCheck = 0;
    this._busy = false;
    // Модели без нативной поддержки tools (или с кривым шаблоном) работают
    // «текстовыми вызовами»: инструменты описываем в промпте, ответ разбираем из текста.
    this.toolsUnsupported = false;
    this.warnedNoTools = false;
  }

  get model() {
    return this.config.model;
  }

  async check() {
    this._lastCheck = Date.now();
    try {
      const list = await withTimeout(this.client.list(), 6000, 'проверка Ollama');
      this.models = (list.models || []).map((m) => m.name || m.model || '').filter(Boolean);
      this.serverUp = true;
      const match = matchModel(this.models, this.config.model);
      this.modelPresent = match.present;
      this.available = this.modelPresent;
      this.lastError = this.modelPresent
        ? match.note || null
        : `модель ${this.config.model} не найдена. Выполни: ollama pull ${this.config.model}`;
      if (match.note) this.logger?.warn('%s', match.note);
      return {
        serverUp: true,
        available: this.available,
        modelPresent: this.modelPresent,
        models: this.models,
        error: this.lastError,
      };
    } catch (error) {
      this.serverUp = false;
      this.available = false;
      this.modelPresent = false;
      this.models = [];
      this.lastError = `Ollama недоступна (${errorMessage(error)}). Запусти: ollama serve`;
      return { serverUp: false, available: false, modelPresent: false, models: [], error: this.lastError };
    }
  }

  /** Проверка с кулдауном (чтобы не душить сервер при каждой задаче). */
  async ensure(minIntervalMs = 30000) {
    if (this.available) return true;
    if (this._busy) return false;
    if (Date.now() - this._lastCheck < minIntervalMs) return false;
    this._busy = true;
    try {
      const res = await this.check();
      return !!res.available;
    } finally {
      this._busy = false;
    }
  }

  statusLine() {
    if (this.available) return `модель ${this.config.model} готова`;
    return this.lastError || 'Ollama не проверена';
  }

  async chat({ messages, tools, format, temperature, numPredict, label = 'ответ' }) {
    if (!this.available) throw new Error(this.lastError || 'Ollama недоступна');
    const started = Date.now();
    const payload = {
      model: this.config.model,
      messages,
      stream: false,
      keep_alive: this.config.keepAlive,
      options: {
        temperature: Number.isFinite(temperature) ? temperature : this.config.temperature,
        num_ctx: this.config.numCtx,
        num_predict: numPredict || this.config.numPredict,
        top_p: 0.9,
      },
    };
    if (tools && tools.length > 0) payload.tools = tools;
    if (format) payload.format = format;

    let response;
    try {
      response = await withTimeout(this.client.chat(payload), this.config.timeoutMs, `Ollama (${label})`);
    } catch (error) {
      const text = errorMessage(error);
      // Некоторые модели (в том числе сборки qwen2.5-coder) не принимают список tools:
      // Ollama отвечает 400 «does not support tools». Не сдаёмся — повторяем без tools,
      // дальше модель вызывает инструменты текстом, а normalizeToolCalls это разбирает.
      if (payload.tools && /does not support tools|tools are not supported|tool calling/i.test(text)) {
        this.toolsUnsupported = true;
        if (!this.warnedNoTools) {
          this.warnedNoTools = true;
          this.logger?.warn(
            'Модель %s не принимает список tools — работаю «текстовыми вызовами» (JSON в ответе)',
            this.config.model,
          );
        }
        const { tools: _dropped, ...rest } = payload;
        try {
          response = await withTimeout(this.client.chat(rest), this.config.timeoutMs, `Ollama (${label})`);
        } catch (secondError) {
          this.lastError = errorMessage(secondError);
          throw new Error(`Ollama не ответила (${label}): ${this.lastError}`);
        }
      } else {
        this.lastError = text;
        throw new Error(`Ollama не ответила (${label}): ${this.lastError}`);
      }
    }
    const ms = Date.now() - started;
    const message = response?.message || { role: 'assistant', content: '' };
    this.logger?.debug('Ollama %s: %d мс, %d символов', label, ms, String(message.content || '').length);
    return message;
  }
}

/**
 * Сопоставляет желаемую модель со списком установленных.
 * Возвращает { present, note }: note — предупреждение, если тег отличается
 * (например, в конфиге 3b, а скачан 7b — работать будет, но поведение другое).
 */
function matchModel(models, wanted) {
  const list = Array.isArray(models) ? models.filter(Boolean) : [];
  const want = String(wanted || '').trim();
  if (!want) return { present: false, note: null };
  if (list.includes(want)) return { present: true, note: null };
  const wantBase = want.split(':')[0];
  const wantTag = want.split(':')[1] || 'latest';
  const sameBase = list.filter((name) => name.split(':')[0] === wantBase);
  if (sameBase.length === 0) return { present: false, note: null };
  const sameTag = sameBase.find((name) => (name.split(':')[1] || 'latest') === wantTag);
  if (sameTag) return { present: true, note: null };
  return {
    present: true,
    note: `в Ollama есть ${sameBase.join(', ')}, но не ${want} — запущу ту, что есть (поведение может отличаться)`,
  };
}

/** Разбирает аргументы «python-стиля»: item="oak_log", count=4 → { item, count }. */
function parsePyArgs(text) {
  const args = {};
  const positional = [];
  const re = /([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|true|false|True|False|null|None|-?\d+(?:\.\d+)?|\[[^\]]*\]|\{[^}]*\})/g;
  let match;
  while ((match = re.exec(String(text || ''))) !== null) {
    const key = match[1];
    let raw = match[2];
    if (/^["']/.test(raw)) args[key] = raw.slice(1, -1);
    else if (/^(true|True)$/.test(raw)) args[key] = true;
    else if (/^(false|False)$/.test(raw)) args[key] = false;
    else if (/^(null|None)$/.test(raw)) args[key] = null;
    else if (/^-?\d+(\.\d+)?$/.test(raw)) args[key] = Number(raw);
    else {
      const parsed = parseJsonLoose(raw.replace(/'/g, '"'));
      if (parsed != null) args[key] = parsed;
    }
  }
  // Позиционные аргументы: get_item("oak_log", 4) — инструмент разложит их по схеме.
  const withoutPairs = String(text || '').replace(/[a-zA-Z_][a-zA-Z0-9_]*\s*=\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^,]+)/g, '');
  for (const piece of withoutPairs.split(',')) {
    const rawToken = piece.trim();
    if (!rawToken) continue;
    if (/^["'].*["']$/.test(rawToken)) positional.push(rawToken.slice(1, -1));
    else if (/^-?\d+(\.\d+)?$/.test(rawToken)) positional.push(Number(rawToken));
    else if (/^(true|false)$/i.test(rawToken)) positional.push(/^true$/i.test(rawToken));
    else if (/^[a-z_][a-z0-9_]{1,40}$/i.test(rawToken)) positional.push(rawToken);
  }
  if (positional.length > 0) args._args = positional;
  return args;
}

/**
 * Текстовые вызовы инструментов — то, как их пишут «кодовые» модели
 * (qwen2.5-coder и подобные):
 *   get_item(item="oak_log", count=4)
 *   {"tool": "mine_block", "arguments": {"block": "oak_log"}}
 *   ```json { "name": "go_to", "arguments": { "player": "Steve" } } ```
 *   <tool_call>{"name":"eat_food","arguments":{}}</tool_call>
 * Возвращает список [{name, args}] — по порядку появления в тексте.
 */
function textToolCalls(text) {
  const source = String(text == null ? '' : text);
  if (!source.trim()) return [];
  const found = [];
  const seen = new Set();
  const add = (name, args, index) => {
    if (typeof name !== 'string') return;
    const clean = name.trim().replace(/^["']|["']$/g, '');
    if (!/^[a-z_][a-z0-9_]{1,40}$/i.test(clean)) return;
    const key = `${clean}:${JSON.stringify(args || {})}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ name: clean, args: args && typeof args === 'object' ? args : {}, index });
  };

  // 1) JSON-объекты в тексте (в том числе в ```json и <tool_call>)
  const objects = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        objects.push({ text: source.slice(start, i + 1), index: start });
        start = -1;
      }
      if (depth < 0) depth = 0;
    }
  }
  for (const obj of objects) {
    const parsed = parseJsonLoose(obj.text);
    if (!parsed || typeof parsed !== 'object') continue;
    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of items) {
      const fn = item && item.function ? item.function : item;
      if (!fn || typeof fn !== 'object') continue;
      const nested = fn.tool_calls || item.tool_calls;
      if (Array.isArray(nested)) {
        for (const call of nested) {
          const inner = call && call.function ? call.function : call;
          if (inner) add(inner.name || inner.tool, normalizeArgs(inner.arguments ?? inner.args ?? inner.parameters), obj.index);
        }
        continue;
      }
      const name = fn.tool || fn.name || fn.action || fn.tool_name;
      if (typeof name === 'string') {
        add(name, normalizeArgs(fn.arguments ?? fn.args ?? fn.parameters ?? fn.params), obj.index);
      } else if (typeof fn.summary === 'string') {
        add('finish', { summary: fn.summary, success: fn.success !== false }, obj.index);
      }
    }
  }

  // 2) python-стиль: name(k=v, ...) — только вне найденных JSON-объектов
  const pyRe = /(?:^|[^\w.])([a-zA-Z_][a-zA-Z0-9_]{1,40})\s*\(([^()]*)\)/g;
  let match;
  while ((match = pyRe.exec(source)) !== null) {
    const insideJson = objects.some((obj) => match.index >= obj.index && match.index < obj.index + obj.text.length);
    if (insideJson) continue;
    const name = match[1];
    // пропускаем то, что похоже на код/обычные слова
    if (/^(if|for|while|print|console|log|function|def|return|len|int|str|json|dumps|loads|range|enumerate|list|dict)$/i.test(name)) continue;
    const before = source.slice(Math.max(0, match.index - 12), match.index + match[0].indexOf(name));
    if (/\b(def|function|class|async|await|return)\s*$/i.test(before)) continue;
    const args = parsePyArgs(match[2]);
    add(name, args, match.index);
  }

  return found.sort((a, b) => a.index - b.index).map(({ name, args }) => ({ name, args }));
}

function normalizeArgs(args) {
  if (args == null) return {};
  if (typeof args === 'string') {
    const parsed = parseJsonLoose(args);
    return parsed && typeof parsed === 'object' ? parsed : {};
  }
  return typeof args === 'object' ? args : {};
}

/**
 * Достаёт tool calls из ответа модели в любом виде:
 *  - message.tool_calls (нативный формат Ollama)
 *  - JSON в тексте: {"tool":"get_item","args":{...}} / {"name":...,"arguments":...}
 *  - JSON с "summary" → это finish
 */
function normalizeToolCalls(message) {
  const calls = [];
  const push = (name, args) => {
    if (typeof name === 'string' && name.trim()) calls.push({ name: name.trim(), args: normalizeArgs(args) });
  };
  if (!message) return calls;

  if (Array.isArray(message.tool_calls)) {
    for (const raw of message.tool_calls) {
      const fn = raw && raw.function ? raw.function : raw;
      push(fn && fn.name, fn && (fn.arguments ?? fn.args ?? fn.parameters));
    }
  }

  if (calls.length === 0 && typeof message.content === 'string' && message.content.trim()) {
    // Сначала общий разбор текстовых вызовов (coder-модели, code fences, python-стиль),
    // и только если он ничего не дал — старый разбор одиночного JSON.
    for (const call of textToolCalls(message.content)) push(call.name, call.args);
    if (calls.length > 0) return calls;
    const parsed = parseJsonLoose(message.content);
    if (parsed) {
      if (Array.isArray(parsed)) {
        for (const item of parsed) push(item && (item.tool || item.name || item.action), item && (item.arguments ?? item.args ?? item.parameters));
      } else if (Array.isArray(parsed.tool_calls)) {
        for (const item of parsed.tool_calls) {
          const fn = item && item.function ? item.function : item;
          push(fn && fn.name, fn && (fn.arguments ?? fn.args));
        }
      } else if (Array.isArray(parsed.actions)) {
        for (const item of parsed.actions) push(item && (item.tool || item.name), item && (item.args ?? item.arguments));
      } else {
        const name = parsed.tool || parsed.name || parsed.action;
        if (name) push(name, parsed.arguments ?? parsed.args ?? parsed.parameters ?? parsed.params);
        else if (typeof parsed.summary === 'string') {
          push('finish', { summary: parsed.summary, success: parsed.success !== false });
        }
      }
    }
  }
  return calls;
}

/** Финальный текст ответа: чистим JSON-обёртки, если модель всё же ответила JSON-ом. */
function extractReplyText(message) {
  const content = sanitizeChat(message?.content || '', 400);
  if (!content) return '';
  const parsed = parseJsonLoose(content);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const text = parsed.summary || parsed.reply || parsed.text || parsed.message || parsed.answer;
    if (typeof text === 'string' && text.trim()) return sanitizeChat(text, 400);
  }
  return truncate(content, 400);
}

/** Журнал действий для финального резюме. */
/**
 * Короткая сводка результата инструмента для журнала.
 * Полный JSON туда попадать не должен: маленькая модель пересказывает его в чат
 * («Позиция: -3, -60, 31 | Ночь | Здоровье...»).
 */
function briefResult(content) {
  const raw = String(content || '');
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return truncate(raw, 120);
  }
  if (!parsed || typeof parsed !== 'object') return truncate(raw, 120);
  if (parsed.ok === false) return `не вышло: ${truncate(parsed.error || 'ошибка', 120)}`;
  const bits = [];
  if (parsed.item) bits.push(`предмет ${parsed.item}`);
  if (parsed.block) bits.push(`блок ${parsed.block}`);
  if (parsed.have != null) bits.push(`стало ${parsed.have}`);
  if (parsed.mined != null) bits.push(`добыто ${parsed.mined}`);
  if (parsed.tossed != null) bits.push(`отдал ${parsed.tossed}`);
  if (parsed.defeated) bits.push(`побеждён ${parsed.defeated}`);
  if (parsed.travelled != null) bits.push(`прошёл ${parsed.travelled} блоков`);
  if (parsed.position && !bits.length) bits.push(`позиция ${parsed.position.x},${parsed.position.y},${parsed.position.z}`);
  if (parsed.note) bits.push(truncate(parsed.note, 90));
  if (parsed.following) bits.push(`иду за ${parsed.following}`);
  return bits.join(', ') || (parsed.connected === false ? 'не в игре' : 'ок');
}

function journalFromDialogue(dialogue, limit = 24) {
  const parts = [];
  for (const message of dialogue) {
    if (message.role === 'tool') {
      parts.push(`[${message.tool_name || 'tool'}] ${briefResult(message.content)}`);
    } else if (message.role === 'assistant' && message.tool_calls) {
      const names = message.tool_calls.map((t) => (t.function ? t.function.name : t.name)).join(', ');
      if (names) parts.push(`вызов: ${names}`);
    }
  }
  return parts.slice(-limit).join('\n') || 'действий не было';
}

module.exports = {
  LLMClient,
  normalizeToolCalls,
  extractReplyText,
  journalFromDialogue,
  briefResult,
  normalizeArgs,
  textToolCalls,
  matchModel,
};
