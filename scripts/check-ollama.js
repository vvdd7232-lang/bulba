'use strict';

/**
 * Проверка Ollama и модели.
 * Запуск: npm run check:ollama
 * Коды выхода: 0 — всё готово, 2 — Ollama не запущена, 3 — нет модели, 4 — модель не отвечает.
 */

const { loadConfig } = require('../src/config');
const { LLMClient } = require('../src/llm');
const { createLogger } = require('../src/logger');

async function main() {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const client = new LLMClient(config.ollama, logger);

  console.log(`Проверяю Ollama: ${config.ollama.url}, модель ${config.ollama.model}`);
  const status = await client.check();

  if (!status.serverUp) {
    console.error('\n❌ Ollama недоступна.');
    console.error('   Запусти сервер Ollama:  ollama serve');
    console.error('   Затем скачай модель:    ollama pull ' + config.ollama.model);
    console.error(`   Детали: ${status.error}`);
    process.exit(2);
  }

  console.log(`✅ Ollama отвечает. Доступные модели: ${status.models.join(', ') || '(нет)'}`);
  if (!status.modelPresent) {
    console.error(`\n❌ Модели ${config.ollama.model} нет.`);
    console.error(`   Выполни: ollama pull ${config.ollama.model}`);
    process.exit(3);
  }

  console.log(`✅ Модель ${config.ollama.model} найдена. Проверяю генерацию...`);
  try {
    const started = Date.now();
    const response = await client.chat({
      messages: [
        { role: 'system', content: 'Отвечай предельно коротко.' },
        { role: 'user', content: 'Скажи одно слово: привет' },
      ],
      temperature: 0.2,
      numPredict: 32,
      label: 'проверка',
    });
    const ms = Date.now() - started;
    console.log(`✅ Модель ответила за ${ms} мс: «${String(response.content || '').trim().slice(0, 120)}»`);
    console.log('\nВсё готово — запускай: npm start');
  } catch (error) {
    console.error('\n❌ Модель не отвечает:', error.message);
    console.error('   Проверь свободную память и попробуй: ollama run ' + config.ollama.model);
    process.exit(4);
  }
}

main().catch((error) => {
  console.error('Ошибка проверки:', error.message);
  process.exit(1);
});
