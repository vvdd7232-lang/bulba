'use strict';

/**
 * ТЕСТОВЫЙ мок Ollama, который ведёт себя как qwen2.5-coder (НЕ нейросеть!).
 *
 * Зачем: coder-модели часто вызывают инструменты «текстом», а не нативным
 * tool_calls, а некоторые сборки вообще отвергают список tools. Этот мок
 * воспроизводит оба поведения, чтобы проверить, что бот всё равно работает:
 *
 *   node scripts/mock-coder-ollama.js [порт] [--no-tools] [--stubborn]
 *   OLLAMA_URL=http://127.0.0.1:11436 npm run start:bot
 *
 * Режимы:
 *   по умолчанию — отвечает на tools текстовым вызовом
 *                  get_item(item="oak_log", count=2) и JSON-ом для finish;
 *   --no-tools   — на запрос с tools отвечает 400 «does not support tools»,
 *                  как настоящая сборка без шаблона инструментов;
 *   --stubborn   — ведёт себя как модель из реального лога: зовёт place_block
 *                  по выдуманным координатам, повторяет один и тот же вызов и
 *                  затем врёт «Готово! Поставил булыжник», а player пишет числом.
 */

const http = require('http');

const PORT = Number(process.argv[2]) || 11436;
const NO_TOOLS = process.argv.includes('--no-tools');
const STUBBORN = process.argv.includes('--stubborn');

function modelName() {
  if (process.env.OLLAMA_MODEL) return process.env.OLLAMA_MODEL;
  try {
    return require('../config.json').ollama.model || 'qwen2.5-coder:3b';
  } catch {
    return 'qwen2.5-coder:3b';
  }
}

function planJson(text) {
  return {
    goal: `выполнить просьбу: ${String(text).slice(0, 80)}`,
    steps: [{ text: 'получить предмет', tool: 'get_item' }],
    needs: [],
    possible: true,
    reason: '',
  };
}

/** Позиция бота из строки состояния — чтобы «выдуманные» координаты были рядом. */
function botPosition(messages) {
  for (const message of [...messages].reverse()) {
    if (message.role !== 'system') continue;
    const match = /позици\w*\s*\((-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\)/.exec(
      String(message.content || ''),
    );
    if (match) {
      return { x: Math.floor(Number(match[1])), y: Math.floor(Number(match[2])), z: Math.floor(Number(match[3])) };
    }
  }
  return null;
}

function reply(body) {
  const messages = body.messages || [];
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const text = String(lastUser ? lastUser.content : '').toLowerCase();
  const hasToolResult = messages.some((m) => m.role === 'tool');

  if (body.format === 'json') {
    return JSON.stringify(planJson(text));
  }
  if (STUBBORN) {
    // 1) «иди ко мне» → go_to с player: 0 (модель пишет номер вместо ника).
    if (/иди|подойди|ко мне|следуй/.test(text)) {
      return '{"tool":"go_to","arguments":{"player":0,"follow":true}}';
    }
    // 2) Три раза один и тот же place_block по координатам, которых не просили.
    const repeats = messages.filter((m) => m.role === 'assistant' && /place_block/.test(String(m.content || ''))).length;
    if (repeats >= 3) {
      // 3) А потом — ложный отчёт об успехе.
      return 'Готово! Поставил булыжник рядом с базой.';
    }
    const pos = botPosition(messages) || { x: 100, y: 64, z: -5 };
    return JSON.stringify({
      tool: 'place_block',
      arguments: { block: 'cobblestone', x: pos.x, y: pos.y + 3, z: pos.z },
    });
  }
  if (hasToolResult) {
    // Как coder-модель: «финальный» ответ тоже JSON-ом, без текста вокруг.
    return '{"tool":"finish","arguments":{"success":true,"summary":"Добыл дерево 🥔"}}';
  }
  if (/где ты|статус/.test(text)) return '{"tool":"get_state","arguments":{}}';
  if (/бревн|дерев|добудь|mine/.test(text)) return 'get_item(item="oak_log", count=2)';
  return '{"tool":"get_item","arguments":{"item":"oak_log","count":2}}';
}

function createServer() {
  return http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/tags') {
        const name = modelName();
        res.end(JSON.stringify({ models: [{ name, model: name, size: 2 * 1024 * 1024 * 1024 }] }));
        return;
      }
      let body = {};
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        body = {};
      }
      if (req.url === '/api/chat' && NO_TOOLS && Array.isArray(body.tools) && body.tools.length > 0) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: `${modelName()} does not support tools` }));
        return;
      }
      if (req.url === '/api/chat') {
        const content = reply(body);
        res.end(
          JSON.stringify({
            model: body.model || modelName(),
            message: { role: 'assistant', content },
            done: true,
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });
}

if (require.main === module) {
  createServer().listen(PORT, '127.0.0.1', () => {
    console.log(
      `[mock-coder-ollama] на http://127.0.0.1:${PORT} (модель ${modelName()}${NO_TOOLS ? ', tools отклоняются' : ''}${
        STUBBORN ? ', режим «упрямая модель»' : ''
      })`,
    );
  });
}

module.exports = { createServer };
