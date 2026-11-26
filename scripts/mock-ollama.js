'use strict';

/**
 * ТЕСТОВЫЙ мок Ollama (НЕ нейросеть!). Нужен только чтобы прогнать всю систему
 * без скачивания модели: имитирует /api/tags и /api/chat с простыми tool calls.
 *
 * Запуск:  node scripts/mock-ollama.js [порт]
 * Потом:   OLLAMA_URL=http://127.0.0.1:11435 npm start
 */

const http = require('http');

const PORT = Number(process.argv[2]) || 11435;

function planJson(body) {
  const userMsg = [...(body.messages || [])].reverse().find((m) => m.role === 'user');
  const text = userMsg ? String(userMsg.content || '') : '';
  return {
    goal: `выполнить просьбу: ${text.slice(0, 80)}`,
    steps: [{ text: 'получить нужный предмет/дойти', tool: 'get_item' }],
    needs: [],
    possible: true,
    reason: '',
  };
}

function chooseTool(body) {
  const userMsg = [...(body.messages || [])].reverse().find((m) => m.role === 'user');
  const text = (userMsg ? String(userMsg.content || '') : '').toLowerCase();
  const hasToolResult = (body.messages || []).some((m) => m.role === 'tool');
  if (hasToolResult) {
    return { tool_calls: [{ function: { name: 'finish', arguments: { success: true, summary: 'Готово (мок-мозг) 🥔' } } }] };
  }
  if (/следуй|за мной|follow/.test(text)) {
    return { tool_calls: [{ function: { name: 'go_to', arguments: { player: 'Steve', follow: true } } }] };
  }
  if (/дай|принеси|передай/.test(text)) {
    return { tool_calls: [{ function: { name: 'give_item', arguments: { item: 'oak_log', count: 2, player: 'Steve' } } }] };
  }
  if (/копай|добудь|бревн|камень/.test(text)) {
    return { tool_calls: [{ function: { name: 'mine_block', arguments: { block: 'oak_log', count: 2 } } }] };
  }
  if (/статус|что делаешь|где ты/.test(text)) {
    return { tool_calls: [{ function: { name: 'get_state', arguments: {} } }] };
  }
  return { tool_calls: [{ function: { name: 'get_item', arguments: { item: 'stone_pickaxe', count: 1 } } }] };
}

function createServer() {
  return http.createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/tags') {
      const wanted = process.env.OLLAMA_MODEL || (() => {
        try {
          return require('../config.json').ollama.model;
        } catch {
          return 'qwen2.5-coder:3b';
        }
      })();
      res.end(JSON.stringify({ models: [{ name: wanted, model: wanted, size: 1024 }] }));
      return;
    }
    if (req.url === '/api/chat') {
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch (_) {
        body = {};
      }
      const message = body.format === 'json' ? { role: 'assistant', content: JSON.stringify(planJson(body)) } : { role: 'assistant', ...chooseTool(body) };
      res.end(JSON.stringify({ model: body.model || 'qwen2.5-coder:3b', message, done: true }));
      return;
    }
    if (req.url === '/api/version') {
      res.end(JSON.stringify({ version: 'mock' }));
      return;
    }
      res.statusCode = 404;
      res.end('{}');
    });
  });
}

/** Поднимает мок-мозг; возвращает промис с http.Server. */
function startMockOllama(port = PORT) {
  const server = createServer();
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

if (require.main === module) {
  startMockOllama(PORT).then(() => {
    console.log(`Мок-мозг Ollama слушает http://127.0.0.1:${PORT}`);
    console.log('Это НЕ настоящая нейросеть — только для тестов интерфейса.');
    console.log(`Запуск Бульбы:  OLLAMA_URL=http://127.0.0.1:${PORT} npm start`);
  });
}

module.exports = { startMockOllama };
