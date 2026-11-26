'use strict';

/**
 * Мастер настройки Бульбы: спрашивает адрес сервера и ник, проверяет подключение
 * и записывает config.json. Ничего не ломает: остальные настройки сохраняются.
 *
 * Запуск:  npm run setup
 * Без вопросов:  node scripts/setup.js --server 192.168.1.10:25565 --nick Bulba --owner Steve --yes
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { loadConfig, normalizeConfig, ROOT, parseServerString, normalizeUsername } = require('../src/config');
const { pingServer } = require('../src/minecraft');

const DEFAULT_CONFIG_PATH = path.join(ROOT, 'config.json');
// Путь можно переопределить: --config другой.json (лаунчер передаёт его сам)
let CONFIG_PATH = process.env.BULBA_CONFIG || DEFAULT_CONFIG_PATH;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--server' || arg === '-s') out.server = argv[++i];
    else if (arg === '--host') out.host = argv[++i];
    else if (arg === '--port' || arg === '-p') out.port = Number(argv[++i]);
    else if (arg === '--nick' || arg === '--username' || arg === '-n') out.username = argv[++i];
    else if (arg === '--owner') out.owner = argv[++i];
    else if (arg === '--version' || arg === '-v') out.version = argv[++i];
    else if (arg === '--config') out.configPath = argv[++i];
    else if (arg === '--yes' || arg === '-y') out.yes = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
  }
  return out;
}

function makeAsker() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (question, fallback) =>
    new Promise((resolve) => {
      rl.question(`${question}${fallback ? ` [${fallback}]` : ''}: `, (answer) => {
        const value = String(answer || '').trim();
        resolve(value || fallback || '');
      });
    });
  return { ask, close: () => rl.close() };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Мастер настройки Бульбы');
    console.log('  npm run setup');
    console.log('  node scripts/setup.js --server 192.168.1.10:25565 --nick Bulba --owner Steve --yes');
    return;
  }

  if (args.configPath) CONFIG_PATH = path.resolve(args.configPath);
  const current = loadConfig({ configPath: CONFIG_PATH });
  console.log('\n🥔 Настройка Бульбы\n');
  console.log(`Сейчас: ${current.host}:${current.port}, ник ${current.username}, версия ${current.version}\n`);

  const interactive = !args.yes && process.stdin.isTTY;
  const io = interactive ? makeAsker() : null;
  const ask = async (question, fallback) => {
    if (io) return io.ask(question, fallback);
    return fallback;
  };

  let server = args.server || (args.host ? `${args.host}${args.port ? `:${args.port}` : ''}` : null);
  if (!server) {
    server = await ask('Адрес сервера (IP:порт или домен)', `${current.host}:${current.port}`);
  }
  const parsed = parseServerString(server) || { host: current.host, port: current.port };
  const host = parsed.host || current.host;
  let port = parsed.port || (args.port && Number(args.port)) || current.port;

  const nickRaw = args.username || (await ask('Ник бота (как он будет в игре)', current.username));
  const username = normalizeUsername(nickRaw, current.username);
  if (username !== nickRaw) console.log(`  ник приведён к допустимому виду: ${username}`);

  const ownerRaw = args.owner !== undefined ? args.owner : await ask('Ник хозяина (кто будет командовать ботом)', current.owner || '');
  const owner = ownerRaw ? normalizeUsername(ownerRaw, null) : current.owner;

  const version = args.version || current.version;

  // Проверяем, что сервер вообще отвечает
  let detected = null;
  try {
    detected = await pingServer({ host, port, timeoutMs: 6000 });
    console.log(`\n✅ Сервер ${host}:${port} отвечает`);
    console.log(`   версия: ${detected.version || '?'}, протокол: ${detected.protocol || '?'}`);
    if (detected.players && Number.isFinite(detected.players.online)) {
      console.log(`   игроков онлайн: ${detected.players.online}/${detected.players.max}`);
    }
  } catch (error) {
    console.log(`\n⚠️  Сервер ${host}:${port} не ответил: ${error.message}`);
    console.log('   Это нормально, если сервер ещё не запущен — настройки всё равно сохранятся.');
  }

  let raw = {};
  try {
    raw = JSON.parse(fs.existsSync(CONFIG_PATH) ? fs.readFileSync(CONFIG_PATH, 'utf8') : '{}');
  } catch {
    raw = {}; // битый файл мастер всё равно перепишет
  }
  delete raw.server; // чтобы «server» не перебивал host/port из мастера
  const patch = { host, port, username, server: null };
  if (owner !== undefined && owner !== null) patch.owner = owner;
  if (version) patch.version = version;
  // Пишем полный конфиг (со всеми умолчаниями), а не только 4 поля:
  // так файл удобно править руками, и настройки не теряются.
  const next = normalizeConfig({ ...raw, ...patch });

  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(next, null, 2)}\n`, 'utf8');

  if (io) io.close();

  console.log(`\n────────────── Сохранено в ${path.relative(ROOT, CONFIG_PATH) || 'config.json'} ──────────────`);
  console.log(`  host:     ${next.host}`);
  console.log(`  port:     ${next.port}`);
  console.log(`  username: ${next.username}`);
  console.log(`  owner:    ${next.owner || '(назначится при первом сообщении)'}`);
  console.log(`  version:  ${next.version}`);
  console.log('─────────────────────────────────────────────────────');
  console.log('\nДальше:');
  console.log('  ollama serve            # если мозг ещё не запущен');
  console.log('  npm run check:ollama    # проверить модель');
  console.log('  npm start               # запустить Бульбу');
}

main()
  .catch((error) => {
    console.error('Мастер настройки упал:', error.message);
    process.exit(1);
  })
  .finally(() => {
    setTimeout(() => process.exit(0), 200);
  });
