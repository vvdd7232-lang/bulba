'use strict';

/**
 * `npm run servers` — список сохранённых серверов и управление ими.
 *
 * Обычно профили создаются в меню запуска (start.bat / npm start), но их можно
 * добавить и заранее, без интерактива:
 *
 *   npm run servers                             # список
 *   npm run servers -- --add "Друзья" 192.168.1.50:25565
 *   npm run servers -- --add "Дом" localhost:25566 --version 1.21.11 --nick bulba_king
 *   npm run servers -- --use "Друзья"           # сделать сервером по умолчанию
 *   npm run servers -- --remove "Друзья"
 *   npm run servers -- --config путь/к/config.json --list
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const profiles = require('../src/profiles');

let CONFIG_PATH = process.env.BULBA_CONFIG || path.join(ROOT, 'config.json');

function paint(code) {
  const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
  return (text) => (useColor ? `\u001b[${code}m${text}\u001b[0m` : String(text));
}
const bold = paint('1');
const dim = paint('2');
const red = paint('31');
const green = paint('32');
const yellow = paint('33');

const ok = (text) => console.log(`  ${green('✔')} ${text}`);
const warn = (text) => console.log(`  ${yellow('!')} ${text}`);
const fail = (text) => console.log(`  ${red('✖')} ${text}`);
const hint = (text) => console.log(`    ${dim(text)}`);

function parseArgs(argv) {
  const out = { action: 'list', name: null, address: null, version: null, username: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--list' || arg === '-l') out.action = 'list';
    else if (arg === '--add' || arg === '-a') {
      out.action = 'add';
      out.name = argv[++i] || null;
      out.address = argv[++i] || null;
    } else if (arg === '--remove' || arg === '--delete' || arg === '-r') {
      out.action = 'remove';
      out.name = argv[++i] || null;
    } else if (arg === '--use' || arg === '-u') {
      out.action = 'use';
      out.name = argv[++i] || null;
    } else if (arg === '--version' || arg === '-v') out.version = argv[++i] || null;
    else if (arg === '--nick' || arg === '--username' || arg === '-n') out.username = argv[++i] || null;
    else if (arg === '--config') CONFIG_PATH = path.resolve(argv[++i] || CONFIG_PATH);
    else if (arg === '--help' || arg === '-h') out.action = 'help';
  }
  return out;
}

function readConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    fail(`Нет файла настроек: ${CONFIG_PATH}`);
    hint('Запусти бота один раз (npm start) — он создаст config.json');
    process.exit(2);
  }
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    fail(`config.json — битый JSON: ${error.message}`);
    hint('Запусти npm start — лаунчер умеет чинить лишние запятые');
    process.exit(2);
  }
}

function writeConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(cfg, null, 2)}\n`);
}

function list(cfg) {
  const items = (Array.isArray(cfg.profiles) ? cfg.profiles : []).map(profiles.normalizeProfile).filter(Boolean);
  console.log('');
  console.log(bold('  🥔 Сохранённые серверы'));
  console.log(dim(`  ${path.relative(process.cwd(), CONFIG_PATH) || CONFIG_PATH}`));
  console.log('');
  if (items.length === 0) {
    console.log(dim('    пока пусто — добавь: npm run servers -- --add "Друзья" 192.168.1.50:25565'));
  }
  items.forEach((profile, index) => {
    const active = cfg.lastProfile && String(cfg.lastProfile).toLowerCase() === profile.name.toLowerCase();
    console.log(`    ${String(index + 1).padStart(2)}) ${profiles.formatProfile(profile)}${active ? green('  ← выбран') : ''}`);
  });
  console.log('');
  console.log(dim(`    сейчас в настройках: ${cfg.host || 'localhost'}:${cfg.port || 25565}`
    + (cfg.version ? `, версия ${cfg.version}` : '') + (cfg.username ? `, ник ${cfg.username}` : '')));
  console.log(dim('    выбрать: npm run servers -- --use "Имя"   (или просто запусти start.bat и выбери в меню)'));
  console.log('');
}

function add(cfg, { name, address, version, username }) {
  if (!name || !address) {
    fail('Нужно имя и адрес: npm run servers -- --add "Друзья" 192.168.1.50:25565');
    hint('Порт можно не писать — возьмётся 25565 или текущий из config.json');
    process.exit(2);
  }
  const parsed = profiles.parseServerInput(address, cfg.port || profiles.DEFAULT_PORT);
  if (!parsed) {
    fail(`Не понял адрес «${address}». Пример: 192.168.1.50:25565 или play.example.com`);
    process.exit(2);
  }
  const profile = profiles.normalizeProfile({
    name,
    host: parsed.host,
    port: parsed.port,
    version: version || cfg.version || 'auto',
    username: username || cfg.username,
  });
  if (!profile) {
    fail('Не получилось собрать профиль');
    process.exit(2);
  }
  const list_ = profiles.addProfile(cfg.profiles, profile);
  writeConfig({ ...cfg, profiles: list_ });
  ok(`Профиль «${profile.name}» сохранён: ${profile.host}:${profile.port}`);
  hint(`Сделать его сервером по умолчанию: npm run servers -- --use "${profile.name}"`);
}

function remove(cfg, name) {
  if (!name) {
    fail('Укажи имя или адрес: npm run servers -- --remove "Друзья"');
    process.exit(2);
  }
  const result = profiles.removeProfile(cfg.profiles, name);
  if (!result.removed) {
    fail(`Профиль «${name}» не найден`);
    list(cfg);
    process.exit(1);
  }
  writeConfig({ ...cfg, profiles: result.profiles });
  ok(`Удалён профиль «${result.removed.name}»`);
}

function use(cfg, name) {
  if (!name) {
    fail('Укажи имя или адрес: npm run servers -- --use "Друзья"');
    process.exit(2);
  }
  const found = profiles.findProfile(cfg.profiles, name);
  if (!found) {
    fail(`Профиль «${name}» не найден`);
    list(cfg);
    process.exit(1);
  }
  const patch = { server: null, host: found.host, port: found.port, lastProfile: found.name };
  if (found.version) patch.version = found.version;
  if (found.username) patch.username = found.username;
  writeConfig({ ...cfg, ...patch });
  ok(`Теперь запускаемся на ${found.host}:${found.port}${found.name !== `${found.host}:${found.port}` ? ` (${found.name})` : ''}`);
  hint('Следующий запуск (start.bat или npm start) пойдёт на этот сервер');
}

function help() {
  console.log('');
  console.log(bold('  🥔 Серверы Бульбы'));
  console.log('');
  console.log('    npm run servers                              список');
  console.log('    npm run servers -- --add "Имя" адрес[:порт]   добавить');
  console.log('          --version 1.21.11 --nick bulba_king     (необязательно)');
  console.log('    npm run servers -- --use "Имя"                выбрать сервером по умолчанию');
  console.log('    npm run servers -- --remove "Имя"             удалить');
  console.log('');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.action === 'help') {
    help();
    return;
  }
  const cfg = readConfig();
  if (args.action === 'add') return add(cfg, args);
  if (args.action === 'remove') return remove(cfg, args.name);
  if (args.action === 'use') return use(cfg, args.name);
  return list(cfg);
}

main();
