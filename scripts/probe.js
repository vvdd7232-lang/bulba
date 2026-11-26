'use strict';

/**
 * `npm run probe` — «пустит ли сервер Бульбу?» без запуска всего бота.
 *
 * Зачем: у серверов с модами (Fabric/Forge) версия в пинге ничего не говорит,
 * а проблема выясняется только на входе. Скрипт:
 *   1) пингует сервер (версия, игроки, моды Forge/NeoForge),
 *   2) пробует войти тем же ником и настройками, что и бот (≈20 с),
 *   3) печатает бренд сервера (fabric/forge/paper/vanilla) и, если не пустили,
 *      что именно сделать — те же подсказки, что увидит бот.
 *
 * Запуск: npm run probe            (берёт host/port/ник/версию из config.json)
 *         npm run probe -- --server 192.168.1.10:25565
 */

const { loadConfig } = require('../src/config');
const { createLogger } = require('../src/logger');
const { pingServer, explainKick, chatComponentToText, decodeBrand } = require('../src/minecraft');
const { errorMessage } = require('../src/utils');
const mineflayer = require('mineflayer');

const WAIT_MS = 25000;

async function probeConnect({ cfg, logger }) {
  return new Promise((resolve) => {
    let bot;
    let settled = false;
    let brand = null;
    const done = (result) => {
      if (settled) return;
      settled = true;
      try {
        if (bot) bot.quit('probe закончен');
      } catch (_) {
        /* уже отключились */
      }
      resolve({ ...result, brand });
    };

    try {
      bot = mineflayer.createBot({
        host: cfg.host,
        port: cfg.port,
        username: cfg.username,
        auth: cfg.auth,
        version: cfg.version === 'auto' ? false : cfg.version,
        hideErrors: true,
      });
    } catch (error) {
      done({ ok: false, error: errorMessage(error) });
      return;
    }

    const timer = setTimeout(() => done({ ok: false, timeout: true }), WAIT_MS);
    if (timer.unref) timer.unref();

    try {
      bot._client.on('custom_payload', (packet) => {
        if (!packet || packet.channel !== 'minecraft:brand') return;
        const decoded = decodeBrand(packet.data);
        if (decoded) brand = decoded;
      });
    } catch (_) {
      /* не критично */
    }

    bot.once('spawn', () => {
      clearTimeout(timer);
      // Бренд (fabric/forge/paper) приходит сразу после входа — даём ему долететь.
      setTimeout(() => done({ ok: true }), 1200);
    });
    bot.once('kicked', (reason) => {
      clearTimeout(timer);
      done({ ok: false, kick: explainKick(reason, { host: cfg.host, port: cfg.port, version: cfg.version }) });
    });
    bot.once('error', (error) => {
      clearTimeout(timer);
      const info = explainKick(errorMessage(error), { host: cfg.host, port: cfg.port, version: cfg.version });
      done({ ok: false, kick: info.suggestedVersion || info.permanent ? info : null, error: errorMessage(error) });
    });
    bot.once('end', () => {
      clearTimeout(timer);
      done({ ok: false, error: 'соединение закрыто до входа в игру' });
    });
  });
}

async function main() {
  const args = process.argv.slice(2);
  const options = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--server' && args[i + 1]) options.server = args[++i];
    else if (args[i] === '--version' && args[i + 1]) options.version = args[++i];
    else if (args[i] === '--nick' && args[i + 1]) options.username = args[++i];
  }
  const cfg = loadConfig(options);
  const logger = createLogger('warn');

  console.log('\n  🥔 Проверка входа на сервер');
  console.log('  ' + '─'.repeat(64));
  console.log(`  Сервер: ${cfg.host}:${cfg.port}   ник: ${cfg.username}   версия: ${cfg.version}`);

  let info = null;
  try {
    info = await pingServer({ host: cfg.host, port: cfg.port, timeoutMs: 6000 });
    const who = info.players ? `, игроков ${info.players.online}/${info.players.max}` : '';
    console.log(`  Пинг:   ${info.version || 'версия неизвестна'}${who}${info.modded ? `, моды: ${info.modded}` : ''}`);
  } catch (error) {
    console.log(`  Пинг:   ❌ ${errorMessage(error)}`);
    console.log('          сервер не запущен / другой порт / файрвол\n');
    process.exitCode = 1;
    return;
  }

  console.log('  Вход:   пробую войти (до 25 с)...');
  const result = await probeConnect({ cfg, logger });

  if (result.ok) {
    console.log(`  ✅ Бульба зашла на сервер${result.brand ? ` (бренд сервера: ${result.brand})` : ''}`);
    if (result.brand && /forge|neoforge/i.test(result.brand)) {
      console.log('     Сервер на Forge/NeoForge: работает, пока моды не требуют клиентскую часть.');
    }
    console.log('     Можно запускать: npm start\n');
    return;
  }

  console.log('  ❌ Не пустили');
  if (result.brand) console.log(`     Бренд сервера: ${result.brand}`);
  if (result.kick) {
    if (result.kick.text) console.log(`     Сервер сказал: ${chatComponentToText(result.kick.text)}`);
    console.log('');
    for (const line of result.kick.advice) console.log(`     🔧 ${line}`);
  } else if (result.timeout) {
    console.log('     Сервер не ответил на вход за 25 с —вероятно версия/античит; проверь config.version');
  } else {
    console.log(`     Ошибка: ${result.error}`);
  }
  console.log('');
  process.exitCode = 1;
}

main().catch((error) => {
  console.error('Проверка упала:', error.stack || error.message);
  process.exit(1);
});
