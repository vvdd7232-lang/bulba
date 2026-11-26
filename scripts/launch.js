'use strict';

/**
 * 🥔 Умный запуск Бульбы — одна команда вместо десяти.
 *
 * Что делает по шагам:
 *   1. проверяет Node.js и npm;
 *   2. проверяет зависимости и, если чего-то нет, сам вызывает `npm install`;
 *   3. проверяет config.json и при необходимости запускает мастер настройки;
 *   4. пингует Minecraft-сервер (host/port/version из настроек);
 *   5. проверяет Ollama: сервер, модель; при желании сам поднимает `ollama serve`;
 *   6. показывает итоговые настройки и запускает бота (src/index.js).
 *
 * Запуск:  npm start            (или start.bat / start.sh в корне проекта)
 *
 * Флаги самого лаунчера (остальное уходит в бота как есть):
 *   --doctor              только диагностика, бота не запускать
 *   --fix                 в режиме --doctor тоже разрешить установку зависимостей
 *   --no-install          не устанавливать зависимости автоматически
 *   --setup               перед запуском прогнать мастер настройки
 *   --yes, -y             не задавать вопросов (отвечать «да»); удобно для скриптов
 *   --pull-model          разрешить `ollama pull`, если модели нет (по умолчанию — только подсказка)
 *   --no-ollama-start     не запускать `ollama serve` автоматически
 *   --skip-server-check   не пинговать Minecraft-сервер
 *   --quiet               меньше служебных сообщений
 *   --help, -h            эта справка + флаги самого бота
 *
 * Настройки лаунчера можно закрепить в config.json:
 *   "launch": { "autoInstall": true, "autoStartOllama": true, "checkServer": true, "pullModel": false }
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const ENTRY = path.join(ROOT, 'src', 'index.js');
let CONFIG_PATH = process.env.BULBA_CONFIG || path.join(ROOT, 'config.json');
const SETUP_SCRIPT = path.join(ROOT, 'scripts', 'setup.js');
const profiles = require('../src/profiles');
const serverwatch = require('../src/serverwatch');

// ──────────────────────────────────────────────────────────────── оформление

const USE_COLOR = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code) => (text) => (USE_COLOR ? `\u001b[${code}m${text}\u001b[0m` : String(text));
const bold = paint('1');
const dim = paint('2');
const red = paint('31');
const green = paint('32');
const yellow = paint('33');
const cyan = paint('36');

const say = (text = '') => console.log(text);
const stepOk = (text) => say(`  ${green('✔')} ${text}`);
const stepWarn = (text) => say(`  ${yellow('!')} ${text}`);
const stepFail = (text) => say(`  ${red('✖')} ${text}`);
const hint = (text) => say(`    ${dim(text)}`);

function header(text) {
  say('');
  say(bold(`🥔 ${text}`));
  say(dim('─'.repeat(64)));
}

// ─────────────────────────────────────────────────────── разбор аргументов

const VALUE_FLAGS = new Set([
  '--server', '-s', '--host', '--port', '-p', '--nick', '--username', '-n',
  '--version', '-v', '--model', '--owner', '--config',
]);

/** Отделяем флаги лаунчера от флагов бота (последние уходят в src/index.js). */
function splitArgs(argv) {
  const launch = {
    doctor: false,
    fix: false,
    noInstall: false,
    forceSetup: false,
    yes: false,
    pullModel: false,
    noOllamaStart: false,
    skipServerCheck: false,
    quiet: false,
    help: false,
    noMenu: false,
    profile: null,
    ownerServer: false,
  };
  const passthrough = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--doctor') launch.doctor = true;
    else if (arg === '--fix') launch.fix = true;
    else if (arg === '--no-install') launch.noInstall = true;
    else if (arg === '--setup') launch.forceSetup = true;
    else if (arg === '--yes' || arg === '-y') launch.yes = true;
    else if (arg === '--pull-model') launch.pullModel = true;
    else if (arg === '--no-ollama-start') launch.noOllamaStart = true;
    else if (arg === '--skip-server-check') launch.skipServerCheck = true;
    else if (arg === '--quiet') launch.quiet = true;
    else if (arg === '--no-menu') launch.noMenu = true;
    else if (arg === '--profile' || arg === '--server-profile') launch.profile = argv[++i] || null;
    else if (arg === '--owner-server' || arg === '--where-owner') launch.ownerServer = true;
    else if (arg === '--help' || arg === '-h') launch.help = true;
    else if (arg === '--no-autonomy') passthrough.push(arg);
    else if (VALUE_FLAGS.has(arg)) {
      passthrough.push(arg);
      if (i + 1 < argv.length) passthrough.push(argv[++i]);
    } else {
      passthrough.push(arg); // неизвестное — пусть решает бот
    }
  }
  if (process.env.BULBA_LAUNCH_YES) launch.yes = true;
  if (process.env.BULBA_NO_INSTALL) launch.noInstall = true;
  return { launch, passthrough };
}

/** Те же ключи, что и в src/index.js — чтобы показать настройки до запуска. */
function configOverrides(passthrough) {
  const options = {};
  for (let i = 0; i < passthrough.length; i += 1) {
    const arg = passthrough[i];
    if (arg === '--server' || arg === '-s') options.server = passthrough[++i];
    else if (arg === '--host') options.host = passthrough[++i];
    else if (arg === '--port' || arg === '-p') options.port = Number(passthrough[++i]);
    else if (arg === '--nick' || arg === '--username' || arg === '-n') options.username = passthrough[++i];
    else if (arg === '--version' || arg === '-v') options.version = passthrough[++i];
    else if (arg === '--model') options.model = passthrough[++i];
    else if (arg === '--owner') options.owner = passthrough[++i];
    else if (arg === '--config') options.configPath = passthrough[++i];
    else if (arg === '--no-autonomy') options.noAutonomy = true;
  }
  return options;
}

// ───────────────────────────────────────────────────────────── вспомогательное

const isWindows = process.platform === 'win32';
const npmCommand = () => (isWindows ? 'npm.cmd' : 'npm');

/**
 * Запуск внешней команды без предупреждения DEP0190.
 * Node 23+ ругается, когда spawn/spawnSync получает массив аргументов вместе
 * с shell: true: аргументы не экранируются. Поэтому на Windows собираем одну
 * строку команды (с кавычками для путей с пробелами) и отдаём её shell.
 */
function quoteArg(part) {
  const text = String(part);
  return /[\s"]/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text;
}

function spawnSafe(cmd, args = [], opts = {}) {
  if (!opts.shell) return spawn(cmd, args, opts);
  const { shell, ...rest } = opts;
  return spawn([cmd, ...args].map(quoteArg).join(' '), { ...rest, shell: true });
}

function spawnSyncSafe(cmd, args = [], opts = {}) {
  if (!opts.shell) return spawnSync(cmd, args, opts);
  const { shell, ...rest } = opts;
  return spawnSync([cmd, ...args].map(quoteArg).join(' '), { ...rest, shell: true });
}

function readPackageJson() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
}

/** Блок "launch" из config.json — читаем максимально осторожно (файла может не быть). */
function readLaunchSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return raw && typeof raw.launch === 'object' && raw.launch ? raw.launch : {};
  } catch {
    return {};
  }
}

function isInstalled(name) {
  try {
    require.resolve(name, { paths: [ROOT] });
    return true;
  } catch {
    return false;
  }
}

/**
 * Одна сессия readline на всё меню: если открывать/закрывать интерфейс на каждый
 * вопрос, буферизованный ввод теряется (а при вставке строки из двух ответов — тем более).
 */
let menuSession = null;

function openMenuSession() {
  if (menuSession || !process.stdin.isTTY) return menuSession;
  menuSession = readline.createInterface({ input: process.stdin, output: process.stdout });
  return menuSession;
}

function closeMenuSession() {
  if (!menuSession) return;
  menuSession.close();
  menuSession = null;
}

/** Задаёт вопрос и возвращает ответ строкой (без терминала — пустую строку). */
function askLine(prompt) {
  if (!process.stdin.isTTY) return Promise.resolve('');
  const rl = menuSession || readline.createInterface({ input: process.stdin, output: process.stdout });
  const own = !menuSession;
  return new Promise((resolve) => {
    rl.question(prompt, (answer) => {
      if (own) rl.close();
      resolve(String(answer == null ? '' : answer).trim());
    });
  });
}

/** Спрашивает да/нет. Без терминала (или с --yes) сразу отвечает «да». */
async function confirm(question, defaultValue = true, assumeYes = false) {
  if (assumeYes || !process.stdin.isTTY) return defaultValue;
  const suffix = defaultValue ? '[Д/н]' : '[д/Н]';
  const value = String(await askLine(`  ${question} ${dim(suffix)} `)).toLowerCase();
  if (!value) return defaultValue;
  return value === 'д' || value === 'да' || value === 'y' || value === 'yes';
}

/** Спрашивает строку. Без терминала возвращает значение по умолчанию. */
async function askText(question, defaultValue = '') {
  if (!process.stdin.isTTY) return defaultValue;
  const suffix = defaultValue ? ` ${dim(`[${defaultValue}]`)}` : '';
  const value = await askLine(`  ${question}${suffix} `);
  return value || defaultValue;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ─────────────────────────────────────────────────── 1. Node.js и npm

function checkRuntime() {
  const version = process.versions.node;
  const major = Number(String(version).split('.')[0]);
  if (major >= 22) {
    stepOk(`Node.js ${version}`);
    return true;
  }
  stepFail(`Node.js ${version} слишком старый — mineflayer требует Node.js 22+`);
  hint('Скачай LTS-версию: https://nodejs.org/ru  (или `nvm install 22`)');
  return false;
}

function checkNpm() {
  const res = spawnSyncSafe(npmCommand(), ['--version'], { cwd: ROOT, encoding: 'utf8', shell: isWindows });
  if (res.error || res.status !== 0) {
    stepFail('npm не найден');
    hint('npm ставится вместе с Node.js: переустанови Node.js с https://nodejs.org');
    return false;
  }
  stepOk(`npm ${String(res.stdout).trim()}`);
  return true;
}

// ─────────────────────────────────────────────────────── 2. Зависимости

function dependenciesStatus() {
  const pkg = readPackageJson();
  const required = [...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {})];
  const missing = required.filter((name) => !isInstalled(name));
  const modulesDir = path.join(ROOT, 'node_modules');
  const stamp = path.join(modulesDir, '.package-lock.json');
  let stale = false;
  if (fs.existsSync(modulesDir) && fs.existsSync(stamp)) {
    const pkgTime = fs.statSync(path.join(ROOT, 'package.json')).mtimeMs;
    const stampTime = fs.statSync(stamp).mtimeMs;
    stale = pkgTime > stampTime + 1500; // package.json меняли позже установки
  }
  return { required, missing, stale, hasModules: fs.existsSync(modulesDir) };
}

function runNpmInstall() {
  say(`  ${cyan('↻')} Устанавливаю зависимости: npm install — это может занять минуту-другую...`);
  const res = spawnSyncSafe(npmCommand(), ['install', '--no-audit', '--no-fund'], {
    cwd: ROOT,
    stdio: 'inherit',
    shell: isWindows,
  });
  return res.status === 0;
}

async function ensureDependencies({ launch, fileLaunch = {}, quiet }) {
  let status;
  try {
    status = dependenciesStatus();
  } catch (error) {
    stepFail(`Не смог прочитать package.json: ${error.message}`);
    hint('Проверь, что запускаешь лаунчер из папки проекта (там же, где package.json).');
    return false;
  }
  const total = status.required.length;
  const present = status.hasModules && status.missing.length === 0;
  const autoInstall = launch.noInstall ? false : fileLaunch.autoInstall !== false;
  const installAllowed = launch.fix || autoInstall;

  if (present && !status.stale) {
    stepOk(`Зависимости на месте (${total} пакетов)`);
    return true;
  }

  if (!present && status.missing.length > 0) {
    stepWarn(`Не хватает пакетов: ${status.missing.join(', ')}`);
  } else if (!status.hasModules) {
    stepWarn('Папки node_modules нет — зависимости не установлены');
  } else {
    // Пакеты есть, но package.json меняли позже установки — не критично.
    if (launch.doctor && !launch.fix) {
      stepWarn('package.json новее установленных пакетов — при обычном запуске обновлю');
      return true;
    }
    stepWarn('package.json новее установленных пакетов — обновляю');
  }

  if (!installAllowed) {
    stepFail('Зависимости не установлены, автозапуск установки выключен');
    hint('Выполни: npm install   (или убери --no-install / поставь "launch.autoInstall": true)');
    return false;
  }
  if (launch.doctor && !launch.fix) {
    stepFail('Режим --doctor: установку не запускаю');
    hint('Добавь --fix, если хочешь, чтобы лаунчер всё поставил сам.');
    return false;
  }

  if (!runNpmInstall()) {
    stepFail('npm install не удался');
    hint('Проверь интернет/прокси и запусти `npm install` вручную в папке проекта.');
    return false;
  }

  const after = dependenciesStatus();
  if (after.missing.length > 0) {
    stepFail(`После установки всё равно нет: ${after.missing.join(', ')}`);
    return false;
  }
  stepOk(`Зависимости установлены (${total} пакетов)`);
  return true;
}

// ─────────────────────────────────────────────────────── 3. config.json

async function runSetupWizard(passthrough, { quiet, auto, extra = {} } = {}) {
  const values = { ...extra, ...configOverrides(passthrough) };
  const flags = [];
  if (path.resolve(CONFIG_PATH) !== path.join(ROOT, 'config.json')) flags.push('--config', CONFIG_PATH);
  if (values.server) flags.push('--server', String(values.server));
  if (values.host) flags.push('--host', String(values.host));
  if (values.port) flags.push('--port', String(values.port));
  if (values.username) flags.push('--nick', String(values.username));
  if (values.version) flags.push('--version', String(values.version));
  if (values.owner) flags.push('--owner', String(values.owner));
  const args = [SETUP_SCRIPT, ...flags];
  if (auto) args.push('--yes');
  if (!quiet) say(`  ${cyan('↻')} Открываю мастер настройки...`);
  const res = spawnSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' });
  return res.status === 0;
}

/**
 * Пытается починить config.json на месте: чаще всего мешают лишние запятые.
 * Возвращает исправленный конфиг или null, если файл безнадёжен.
 */
function tryRepairConfig() {
  const text = fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '');
  const fixed = text.replace(/,\s*([}\]])/g, '$1');
  try {
    const parsed = JSON.parse(fixed);
    const { normalizeConfig } = require('../src/config');
    const cfg = normalizeConfig(parsed);
    const backup = path.join(ROOT, 'config.broken.json');
    try {
      fs.copyFileSync(CONFIG_PATH, backup); // сохраняем оригинал ДО правки
    } catch {
      /* не критично */
    }
    fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(cfg, null, 2)}\n`);
    return cfg;
  } catch {
    return null;
  }
}

/** Вытаскивает значения из битого файла регэкспами — чтобы не потерять настройки. */
function salvageConfigValues() {
  const out = {};
  try {
    const text = fs.readFileSync(CONFIG_PATH, 'utf8');
    const pick = (key) => {
      const match = text.match(new RegExp(`"${key}"\\s*:\\s*"([^"]*)"`));
      return match ? match[1] : null;
    };
    const number = (key) => {
      const match = text.match(new RegExp(`"${key}"\\s*:\\s*(\\d+)`));
      return match ? Number(match[1]) : null;
    };
    const host = pick('host');
    const port = number('port');
    const username = pick('username');
    const version = pick('version');
    const owner = pick('owner');
    const server = pick('server');
    if (host) out.host = host;
    if (port) out.port = port;
    if (username) out.username = username;
    if (version) out.version = version;
    if (owner) out.owner = owner;
    if (server) out.server = server;
  } catch {
    /* файл вообще не читается — ничего не спасём */
  }
  return out;
}

async function ensureConfig({ launch, passthrough, quiet }) {
  const auto = launch.yes || !process.stdin.isTTY;

  if (!fs.existsSync(CONFIG_PATH)) {
    stepWarn('config.json не найден — запускаю мастер настройки');
    if ((await runSetupWizard(passthrough, { quiet, auto })) && fs.existsSync(CONFIG_PATH)) {
      stepOk('config.json создан');
      return true;
    }
    stepFail('Не удалось создать config.json');
    hint(`Создай файл ${CONFIG_PATH} или запусти: npm run setup`);
    return false;
  }

  try {
    JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    const shown = path.relative(ROOT, CONFIG_PATH);
    stepOk(`config.json на месте (${shown && !shown.startsWith('..') ? shown : CONFIG_PATH})`);
    return true;
  } catch (error) {
    stepFail(`config.json — битый JSON: ${error.message}`);

    const repaired = tryRepairConfig();
    if (repaired) {
      stepOk('Сам починил файл (лишние запятые/хвосты) — настройки сохранены');
      if (!quiet) hint('Оригинал на всякий случай: config.broken.json');
      return true;
    }

    const values = salvageConfigValues();
    if (Object.keys(values).length) {
      hint(`Что успел вытащить: ${Object.entries(values).map(([k, v]) => `${k}=${v}`).join(', ')}`);
    }
    const fix = await confirm('Пересоздать файл мастером? (старый сохраню как config.broken.json)', true, auto);
    if (!fix) {
      hint('Открой файл в редакторе и поправь синтаксис — часто мешают лишние запятые.');
      return false;
    }
    try {
      fs.copyFileSync(CONFIG_PATH, path.join(ROOT, 'config.broken.json'));
    } catch {
      /* не критично */
    }
    fs.unlinkSync(CONFIG_PATH);
    if ((await runSetupWizard(passthrough, { quiet, auto: true, extra: values })) && fs.existsSync(CONFIG_PATH)) {
      stepOk('config.json пересоздан');
      return true;
    }
    stepFail('Не удалось пересоздать config.json');
    return false;
  }
}

// ─────────────────────────────────────── 3.5. выбор сервера (профили)

/** Читает config.json «как есть» — для меню профилей нужны поля, а не готовый cfg. */
function readConfigJson() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    return null;
  }
}

/** Меняет только указанные поля в config.json, остальное не трогает. */
function patchConfig(patch) {
  const current = readConfigJson();
  if (!current) return false;
  const next = { ...current, ...patch };
  try {
    fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(next, null, 2)}\n`);
    return true;
  } catch (error) {
    stepWarn(`Не смог сохранить настройки: ${error.message}`);
    return false;
  }
}

function profilesFrom(raw) {
  return (Array.isArray(raw && raw.profiles) ? raw.profiles : [])
    .map((item) => profiles.normalizeProfile(item))
    .filter(Boolean);
}

/** Записывает профиль в config.json (host/port/версию/ник) и запоминает выбор. */
function useProfile(profile, list) {
  const patch = {
    server: null,
    host: profile.host,
    port: profile.port,
    lastProfile: profile.name,
  };
  if (profile.version) patch.version = profile.version;
  if (profile.username) patch.username = profile.username;
  if (Array.isArray(list)) patch.profiles = list;
  return patchConfig(patch);
}

function printServerMenu(list, raw) {
  header('Какой сервер?');
  const current = `${raw && raw.host ? raw.host : 'localhost'}:${raw && raw.port ? raw.port : 25565}`;
  const lastProfile = raw && raw.lastProfile ? String(raw.lastProfile) : null;
  if (list.length === 0) {
    say(dim('  сохранённых серверов пока нет'));
  }
  list.forEach((profile, index) => {
    const mark = lastProfile && profile.name.toLowerCase() === lastProfile.toLowerCase() ? green(' ← прошлый запуск') : '';
    say(`  ${bold(String(index + 1))}) ${profiles.formatProfile(profile)}${mark}`);
  });
  say(`  ${bold('f')}) зайти туда, где сейчас владелец (проверить серверы из списка)`);
  say(`  ${bold('n')}) новый сервер — ввести IP и порт и сохранить`);
  if (list.length > 0) say(`  ${bold('d')}) удалить профиль`);
  say(`  ${bold('s')}) мастер настройки (ник, владелец, Ollama)`);
  say(`  ${bold('Enter')}) запустить как в прошлый раз — ${current}`);
  say(`  ${bold('q')}) выйти`);
  say('');
}

/** Пинг сервера для поиска владельца (тот же ping, что в проверке подключения). */
async function pingForWatch(host, port, timeoutMs) {
  const { pingServer } = require('../src/minecraft');
  return pingServer({ host, port, timeoutMs: timeoutMs || 6000 });
}

/**
 * «Зайти туда, где сейчас владелец»: пингуем сохранённые серверы и ищем ник
 * владельца в списке игроков. Если нашли — переключаемся на этот сервер и
 * включаем слежение, чтобы бот переехал и в следующий раз сам.
 */
async function findOwnerServerFlow({ quiet } = {}) {
  const raw = readConfigJson() || {};
  const owner = String(raw.owner || '').trim();
  const profileList = profilesFrom(raw);
  const extra = Array.isArray(raw.ownerWatch && raw.ownerWatch.servers) ? raw.ownerWatch.servers : [];
  const servers = serverwatch.collectServers({
    config: { host: raw.host, port: raw.port },
    profiles: profileList,
    extra,
  });

  header('Где сейчас владелец?');
  if (!owner) {
    stepWarn('Владелец ещё не задан');
    hint('Открой мастер настройки (пункт «s») и укажи ник владельца');
    return null;
  }
  if (servers.length === 0) {
    stepWarn('Нет серверов для проверки');
    hint('Добавь серверы: пункт «n» или `npm run servers`');
    return null;
  }

  say(`  Владелец: ${bold(owner)} · проверяю ${servers.length} сервер(ов)...`);
  const result = await serverwatch.findOwnerServer({
    servers,
    owner,
    ping: pingForWatch,
  });

  for (const item of result.checked) {
    const where = `${item.server.host}:${item.server.port}`;
    if (!item.up) {
      say(`  ${dim('×')} ${where} — не отвечает (${item.error})`);
    } else if (item.hidden) {
      say(`  ${dim('?')} ${where} — онлайн ${item.online ?? '?'}, список игроков скрыт`);
    } else if (item.hasOwner) {
      say(`  ${green('●')} ${where} — ${bold(owner)} здесь! (онлайн ${item.online ?? '?'})`);
    } else {
      say(`  ${dim('○')} ${where} — владельца нет (онлайн ${item.online ?? '?'})`);
    }
  }

  if (!result.found) {
    say('');
    if (result.hidden.length > 0) {
      stepWarn('Владелец нигде не виден, но часть серверов скрывает список игроков');
      hint('Скажи адрес прямо: пункт «n» или в игре «перейди на ip:порт»');
    } else {
      stepWarn(`Ни на одном сервере из списка ${owner} не видно`);
      hint('Проверь ник в мастере настройки (пункт «s») или добавь сервер (пункт «n»)');
      hint('Бот проверяет только сохранённые серверы: новый сервер нужно один раз добавить');
    }
    return null;
  }

  const patch = {
    server: null,
    host: result.found.host,
    port: result.found.port,
    ownerWatch: { ...(raw.ownerWatch || {}), enabled: true, servers: rememberWatchServers(raw, [result.found]) },
  };
  if (patchConfig(patch)) {
    stepOk(`Сервер: ${result.found.host}:${result.found.port}`);
    hint('Слежение включено: если владелец перейдёт на другой сервер из списка — Бульба переедет сам');
    if (!quiet) hint('слежение можно выключить в игре командой «следить выкл» (консоль)');
  }
  return result.found;
}

/** Дописывает серверы в ownerWatch.servers, без дублей. */
function rememberWatchServers(raw, servers) {
  const current = Array.isArray(raw.ownerWatch && raw.ownerWatch.servers) ? raw.ownerWatch.servers : [];
  const seen = new Set(
    current.map((item) => (typeof item === 'string' ? item : `${item.host}:${item.port}`).toLowerCase()),
  );
  const out = [...current];
  for (const server of servers || []) {
    if (!server || !server.host) continue;
    const entry = `${server.host}:${Number(server.port) || 25565}`;
    if (seen.has(entry.toLowerCase())) continue;
    seen.add(entry.toLowerCase());
    out.push(entry);
  }
  return out.slice(-40);
}

/** Запоминает сервер в списке наблюдения (когда выбрали профиль или ввели новый). */
function rememberWatchServer(server) {
  if (!server || !server.host) return;
  const raw = readConfigJson() || {};
  patchConfig({ ownerWatch: { ...(raw.ownerWatch || {}), servers: rememberWatchServers(raw, [server]) } });
}

/** Новый сервер: адрес → порт → название → сохранить? */
async function createServerProfile(list, raw, { quiet } = {}) {
  const address = await askText('IP или домен (можно с портом, например 192.168.1.50:25599):');
  if (!address) {
    stepWarn('Адрес не введён — возвращаюсь в меню');
    return { list, profile: null };
  }
  const parsed = profiles.parseServerInput(address, (raw && raw.port) || 25565);
  if (!parsed) {
    stepWarn(`Не понял адрес «${address}». Пример: 192.168.1.50:25565 или play.example.com`);
    return { list, profile: null };
  }
  const portText = await askText('Порт:', String(parsed.port));
  const port = Number(portText);
  if (!Number.isFinite(port) || port < 1 || port > 65535) {
    stepWarn(`Порт «${portText}» не подходит (нужно 1–65535)`);
    return { list, profile: null };
  }
  const name = await askText('Название профиля:', `${parsed.host}:${port}`);
  const profile = profiles.normalizeProfile({
    name,
    host: parsed.host,
    port,
    version: (raw && raw.version) || 'auto',
    username: raw && raw.username,
  });
  if (!profile) {
    stepWarn('Не получилось собрать профиль — попробуй ещё раз');
    return { list, profile: null };
  }
  const save = await confirm('Сохранить в список серверов?', true, false);
  const nextList = save ? profiles.addProfile(list, profile) : list;
  if (useProfile(profile, nextList)) {
    rememberWatchServer(profile);
    stepOk(`Сервер: ${profile.host}:${profile.port}${profile.name !== `${profile.host}:${profile.port}` ? ` (${profile.name})` : ''}`);
    if (save) hint(`Профиль «${profile.name}» сохранён в ${path.relative(ROOT, CONFIG_PATH) || CONFIG_PATH}`);
  }
  if (!quiet) hint('Ник и владельца можно поменять в мастере настройки: пункт «s»');
  return { list: nextList, profile };
}

/** Удаление профиля из списка. */
async function deleteServerProfile(list, { quiet } = {}) {
  if (list.length === 0) {
    stepWarn('Список пуст — удалять нечего');
    return list;
  }
  const answer = await askText(`Какой профиль удалить (номер или название)?`);
  const found = profiles.findProfile(list, answer);
  if (!found) {
    stepWarn('Не нашёл такой профиль');
    return list;
  }
  const result = profiles.removeProfile(list, found.name);
  if (patchConfig({ profiles: result.profiles })) {
    stepOk(`Удалён профиль «${found.name}»`);
    if (!quiet) hint('Сервер из настроек не меняется — поменять можно пунктом «n» или в мастере');
  }
  return result.profiles;
}

/** Применяет профиль по имени (флаг --profile) без меню. */
function applyProfileByName(name, { quiet } = {}) {
  const raw = readConfigJson() || {};
  const list = profilesFrom(raw);
  const found = profiles.findProfile(list, name);
  if (!found) {
    stepWarn(`Профиль «${name}» не найден${list.length ? `. Есть: ${list.map((p) => p.name).join(', ')}` : ''}`);
    return false;
  }
  if (useProfile(found, list)) {
    rememberWatchServer(found);
    if (!quiet) stepOk(`Профиль «${found.name}»: ${found.host}:${found.port}`);
  }
  return true;
}

/**
 * Меню выбора сервера при запуске (в том числе из start.bat).
 * Меню не показывается, если адрес задан флагом (--server/--host/--port),
 * если передан --yes или запуск без терминала.
 */
async function chooseServerInteractive({ launch, passthrough, quiet }) {
  const explicit = configOverrides(passthrough);
  if (launch.profile) {
    applyProfileByName(launch.profile, { quiet });
    return;
  }
  if (launch.noMenu || launch.yes || !process.stdin.isTTY) return;
  if (explicit.server || explicit.host || explicit.port) {
    if (!quiet) hint('Адрес задан флагом — меню выбора сервера пропускаю');
    return;
  }

  if (launch.ownerServer) {
    const found = await findOwnerServerFlow({ quiet });
    if (found) return;
    hint('Не нашёл — покажу меню, выбери сервер вручную');
  }

  let raw = readConfigJson() || {};
  let list = profilesFrom(raw);
  openMenuSession();

  try {
  for (;;) {
    printServerMenu(list, raw);
    const answer = (await askText('Выбор:', '')).trim().toLowerCase();
    if (!answer) {
      // Enter — запускаем с текущими настройками
      if (!quiet && list.length > 0) stepOk('Оставляю прошлые настройки');
      return;
    }
    if (answer === 'q' || answer === 'й' || answer === 'quit' || answer === 'exit') {
      say('');
      say('  Ок, выходим. Запустить снова: start.bat или npm start');
      say('');
      process.exit(0);
    }
    if (answer === 'n' || answer === 'н' || answer === 'new') {
      const created = await createServerProfile(list, raw, { quiet });
      list = created.list;
      raw = readConfigJson() || raw;
      if (created.profile) return;
      continue;
    }
    if (answer === 'f' || answer === 'а') {
      const found = await findOwnerServerFlow({ quiet });
      raw = readConfigJson() || raw;
      list = profilesFrom(raw);
      if (found) return;
      continue;
    }
    if ((answer === 'd' || answer === 'у') && list.length > 0) {
      list = await deleteServerProfile(list, { quiet });
      raw = readConfigJson() || raw;
      continue;
    }
    if (answer === 's' || answer === 'ы' || answer === 'setup') {
      // Мастер — отдельный процесс со своим вводом: свой readline отпускаем.
      closeMenuSession();
      const done = await runSetupWizard([], { quiet, auto: false });
      openMenuSession();
      if (done) {
        raw = readConfigJson() || raw;
        list = profilesFrom(raw);
        stepOk('Настройки обновлены');
      }
      continue;
    }
    const found = profiles.findProfile(list, answer);
    if (!found) {
      stepWarn('Не понял выбор. Введи номер профиля, «n» — новый сервер, или Enter');
      continue;
    }
    if (useProfile(found, list)) {
      stepOk(`Сервер: ${found.host}:${found.port}${found.name !== `${found.host}:${found.port}` ? ` (${found.name})` : ''}`);
      rememberWatchServer(found);
    }
    return;
  }
  } finally {
    closeMenuSession();
  }
}

// ──────────────────────────────────────────────── 4. Minecraft-сервер

async function checkMinecraftServer(cfg) {
  let pingServer;
  let explainConnectError;
  try {
    ({ pingServer, explainConnectError } = require('../src/minecraft'));
  } catch (error) {
    stepWarn('Не смог проверить сервер (не загрузились модули)');
    hint(error.message);
    return { ok: false, skipped: true };
  }
  try {
    const info = await pingServer({ host: cfg.host, port: cfg.port, timeoutMs: 6000 });
    const who = info.players ? `, игроков ${info.players.online}/${info.players.max}` : '';
    const loader = info.modded ? ` (моды: ${info.modded})` : '';
    stepOk(`Minecraft-сервер ${cfg.host}:${cfg.port} отвечает: ${info.version || 'версия неизвестна'}${who}${loader}`);
    if (cfg.version !== 'auto' && info.version && info.version !== cfg.version) {
      stepWarn(`У сервера версия ${info.version}, а в настройках ${cfg.version} — бот сам подстроится при кике, либо поставь "version": "auto"`);
    }
    if (info.modded) {
      hint('Сервер с модами. Моды без клиентской части (Lithium, FerriteCore, Carpet) боту не мешают.');
      hint('Если не пустит и попросит Fabric — раздел 2.6 README, там же мод-байпас.');
    }
    hint('Хочешь проверить вход заранее: npm run probe -- --server ' + `${cfg.host}:${cfg.port}`);
    return { ok: true, info };
  } catch (error) {
    const text = explainConnectError(error, { host: cfg.host, port: cfg.port });
    stepWarn(`Minecraft: ${text}`);
    hint('Проверь: сервер запущен? онлайн-режим выключен (online-mode=false)? порт тот же?');
    hint('Порт и адрес можно поменять: npm start -- --server 192.168.1.10:25565');
    hint(`Проверить вход отдельно от бота: npm run probe -- --server ${cfg.host}:${cfg.port}`);
    return { ok: false, error: text };
  }
}

// ────────────────────────────────────────────────────────── 5. Ollama

async function fetchJson(url, timeoutMs = 3000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function ollamaBinary() {
  const res = spawnSyncSafe(isWindows ? 'ollama.exe' : 'ollama', ['--version'], { encoding: 'utf8', shell: isWindows });
  return res.error ? null : (isWindows ? 'ollama.exe' : 'ollama');
}

function modelIsPresent(models, wanted) {
  const base = (name) => String(name || '').split(':')[0];
  return models.some((model) => {
    const name = model.name || model.model || '';
    return name === wanted || name === `${wanted}:latest` || (base(name) === base(wanted) && !wanted.includes(':'));
  });
}

async function ollamaStatus(cfg) {
  try {
    const data = await fetchJson(`${cfg.ollama.url.replace(/\/$/, '')}/api/tags`);
    const models = Array.isArray(data.models) ? data.models : [];
    return { up: true, models };
  } catch (error) {
    return { up: false, models: [], error };
  }
}

async function ensureOllama({ cfg, launch, quiet }) {
  let status = await ollamaStatus(cfg);
  if (!status.up && !launch.noOllamaStart && (cfg.launch?.autoStartOllama ?? true)) {
    const bin = ollamaBinary();
    if (bin) {
      stepWarn('Ollama не запущена — поднимаю `ollama serve` в фоне');
      try {
        const child = spawnSafe(bin, ['serve'], { detached: true, stdio: 'ignore', shell: isWindows });
        child.unref();
        for (let i = 0; i < 30; i += 1) {
          await sleep(500);
          status = await ollamaStatus(cfg);
          if (status.up) break;
        }
      } catch (error) {
        hint(`Не получилось запустить: ${error.message}`);
      }
    }
  }

  if (!status.up) {
    stepWarn('Ollama недоступна');
    hint('Установи её: https://ollama.com/download  и запусти `ollama serve`');
    hint('Без мозга Бульба работает на простых правилах — подключение к серверу это не блокирует.');
    return { up: false, modelReady: false };
  }

  const ready = modelIsPresent(status.models, cfg.ollama.model);
  if (ready) {
    stepOk(`Ollama на связи, модель ${cfg.ollama.model} загружена`);
    return { up: true, modelReady: true };
  }

  stepWarn(`Ollama работает, но модели «${cfg.ollama.model}» нет`);
  const list = status.models.map((m) => m.name).filter(Boolean);
  if (list.length) hint(`Есть модели: ${list.slice(0, 8).join(', ')}${list.length > 8 ? '…' : ''}`);
  const allowed = launch.pullModel || (cfg.launch?.pullModel ?? false);
  if (allowed) {
    const bin = ollamaBinary();
    if (!bin) {
      stepFail('Ollama-клиент не найден в PATH — скачать модель не могу');
      hint(`Скачай вручную: ollama pull ${cfg.ollama.model}`);
      return { up: true, modelReady: false };
    }
    say(`  ${cyan('↻')} Скачиваю модель: ollama pull ${cfg.ollama.model} (может быть долго)`);
    const res = spawnSyncSafe(bin, ['pull', cfg.ollama.model], { stdio: 'inherit', shell: isWindows });
    const again = await ollamaStatus(cfg);
    const ok = res.status === 0 && modelIsPresent(again.models, cfg.ollama.model);
    if (ok) {
      stepOk(`Модель ${cfg.ollama.model} готова`);
      return { up: true, modelReady: true };
    }
    stepFail('Скачать модель не вышло');
    hint(`Попробуй вручную: ollama pull ${cfg.ollama.model}`);
    return { up: true, modelReady: false };
  }

  hint(`Скачай модель вручную (это разово): ollama pull ${cfg.ollama.model}`);
  hint('Или разреши лаунчеру: npm start -- --pull-model');
  return { up: true, modelReady: false };
}

// ─────────────────────────────────────────────────── 6. Итог и запуск

function printSettings(cfg, checks) {
  header('Настройки запуска');
  const rows = [
    ['Сервер', `${cfg.host}:${cfg.port}`],
    ['Версия', `${cfg.version}${checks.minecraft?.info?.version && cfg.version === 'auto' ? ' (определит сервер)' : ''}`],
    ['Ник', cfg.username],
    ['Хозяин', cfg.owner || 'назначится при первом сообщении в чате'],
    ['Мозг', `${cfg.ollama.model} @ ${cfg.ollama.url}`],
    ['Свободный режим', cfg.autonomy?.enabled ? 'включён' : 'выключен'],
    ['Память', cfg.memoryFile],
  ];
  const width = Math.max(...rows.map(([key]) => key.length));
  for (const [key, value] of rows) {
    say(`  ${dim(key.padEnd(width))}  ${value}`);
  }
  say('');
}

function printSummary(checks) {
  const items = [
    ['Node.js', checks.runtime],
    ['npm', checks.npm],
    ['зависимости', checks.dependencies],
    ['config.json', checks.config],
    ['Minecraft-сервер', checks.minecraft?.ok],
    ['Ollama', checks.ollama?.up],
    ['модель', checks.ollama?.modelReady],
  ];
  say('');
  for (const [name, value] of items) {
    const mark = value === true ? green('OK') : value === false ? yellow('нет') : dim('—');
    say(`  ${name.padEnd(18)} ${mark}`);
  }
  say('');
}

function startBot(passthrough) {
  header('Запуск Бульбы');
  say(dim('  Ctrl+C — остановить бота. Бот ест, копает и слушается в чате.'));
  say('');
  const child = spawn(process.execPath, [ENTRY, ...passthrough], {
    cwd: ROOT,
    stdio: 'inherit',
    env: process.env,
  });

  const forward = (signal) => {
    try {
      child.kill(signal);
    } catch {
      /* процесс уже завершился */
    }
  };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));

  child.on('error', (error) => {
    stepFail(`Не смог запустить бота: ${error.message}`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    if (signal) say(`\n  Бот остановлен сигналом ${signal}`);
    else if (code !== 0) say(`\n  Бот завершился с кодом ${code}`);
    else say('\n  Бот вышел. Пока-пока 🥔');
    process.exit(code == null ? 0 : code);
  });
}

function printHelp() {
  say('');
  say(bold('🥔 BULBA AI — запуск одной командой'));
  say('');
  say('  npm start                          всё проверит и запустит бота');
  say('  npm start -- --server 192.168.1.10:25565 --nick Bulba');
  say('  npm start -- --profile "Друзья"     запуск с сохранённым сервером без меню');
  say('  npm start -- --doctor              только диагностика (ничего не запускает)');
  say('  npm start -- --setup               сначала мастер настройки');
  say('  npm run doctor                     то же, что --doctor');
  say('');
  say(bold('  Флаги лаунчера:'));
  say('    --doctor            проверить окружение и выйти');
  say('    --fix               в --doctor разрешить установку зависимостей');
  say('    --no-install        не ставить зависимости автоматически');
  say('    --setup             прогнать мастер настройки перед запуском');
  say('    --yes, -y           не задавать вопросов');
  say('    --pull-model        разрешить ollama pull, если модели нет');
  say('    --no-ollama-start   не поднимать ollama serve автоматически');
  say('    --skip-server-check не пинговать Minecraft-сервер');
  say('    --profile ИМЯ       сервер из сохранённого списка (без меню)');
  say('    --no-menu           не показывать меню выбора сервера');
  say('    --owner-server      зайти на тот сервер, где сейчас владелец');
  say('    --quiet             меньше служебных сообщений');
  say('');
  say(bold('  Флаги бота (передаются как есть):'));
  say('    --server -s, --host, --port -p, --nick -n/-username, --version -v,');
  say('    --owner, --model, --config, --no-autonomy, --help');
  say('');
  say(bold('  Файлы:'));
  say(`    настройки — ${path.relative(ROOT, CONFIG_PATH) || CONFIG_PATH}`);
  say('    серверы   — npm run servers (список/добавить/удалить/выбрать)');
  say('    мастер   — npm run setup');
  say('    инструкция — README.md');
  say('');
}

function printBotHelp(passthrough) {
  const res = spawnSync(process.execPath, [ENTRY, ...passthrough, '--help'], { cwd: ROOT, stdio: 'inherit' });
  if (res.status !== 0) {
    hint('Подробная справка бота появится после установки зависимостей (npm install).');
  }
}

// ─────────────────────────────────────────────────────────────── главное

async function main() {
  const { launch, passthrough } = splitArgs(process.argv.slice(2));
  // --config уходит и в лаунчер, и в бота: проверять надо тот же файл
  const cfgIndex = passthrough.indexOf('--config');
  if (cfgIndex >= 0 && passthrough[cfgIndex + 1]) CONFIG_PATH = path.resolve(passthrough[cfgIndex + 1]);

  say('');
  say(bold('🥔 BULBA AI — автозапуск'));

  if (launch.help) {
    printHelp();
    if (dependenciesStatus().missing.length === 0) printBotHelp(passthrough);
    return;
  }

  header('Проверка окружения');
  const runtime = checkRuntime();
  if (!runtime) process.exit(1);
  const npmOk = checkNpm();

  const fileLaunch = readLaunchSettings();
  const dependencies = await ensureDependencies({ launch, fileLaunch, quiet: launch.quiet });
  if (!dependencies) process.exit(3);
  if (!npmOk) process.exit(3);

  header('Настройки');
  if (launch.forceSetup) {
    if (!(await runSetupWizard(passthrough, { quiet: launch.quiet, auto: launch.yes || !process.stdin.isTTY }))) {
      stepFail('Мастер настройки не смог сохранить config.json');
      process.exit(2);
    }
  }
  const configOk = await ensureConfig({ launch, passthrough, quiet: launch.quiet });
  if (!configOk) process.exit(2);

  // Меню «какой сервер?» — с сохранёнными профилями (см. config.json → profiles).
  await chooseServerInteractive({ launch, passthrough, quiet: launch.quiet });

  let cfg;
  try {
    const { loadConfig } = require('../src/config');
    cfg = loadConfig(configOverrides(passthrough));
    stepOk(`Настройки: ${cfg.host}:${cfg.port}, ник ${cfg.username}, версия ${cfg.version}`);
  } catch (error) {
    stepFail(`Не смог прочитать настройки: ${error.message}`);
    process.exit(2);
  }

  const checks = { runtime, npm: npmOk, dependencies, config: configOk };

  header('Проверка подключения');
  const skipServer = launch.skipServerCheck || cfg.launch?.checkServer === false;
  if (skipServer) {
    stepWarn('Проверку Minecraft-сервера пропускаю (--skip-server-check)');
  } else {
    checks.minecraft = await checkMinecraftServer(cfg);
    if (!checks.minecraft.ok && !checks.minecraft.skipped) {
      const go = await confirm('Сервер сейчас не отвечает. Запустить бота всё равно?', true, launch.yes);
      if (!go) {
        say('');
        say('  Ок, выхожу. Запусти сервер и повтори: npm start');
        say('');
        process.exit(4);
      }
    }
  }

  checks.ollama = await ensureOllama({ cfg, launch, quiet: launch.quiet });

  if (launch.doctor) {
    header('Диагностика завершена');
    printSummary(checks);
    // Ollama без модели — не приговор (есть аварийный режим), а вот сервер и
    // зависимости должны быть в порядке.
    const ready = checks.dependencies && checks.config && checks.minecraft?.ok !== false;
    if (ready) {
      say(green('  Всё готово к запуску: npm start'));
      if (!checks.ollama?.modelReady) {
        say(yellow('  Без мозга Бульба будет работать на простых правилах.'));
      }
    } else {
      say(red('  Есть проблемы — смотри сообщения выше'));
    }
    say('');
    process.exit(ready ? 0 : 1);
  }

  printSettings(cfg, checks);
  startBot(passthrough);
}

if (require.main === module) {
  main().catch((error) => {
    console.error('');
    stepFail(`Неожиданная ошибка лаунчера: ${error.message}`);
    if (process.env.DEBUG) console.error(error.stack);
    process.exit(1);
  });
}

module.exports = {
  main,
  splitArgs,
  configOverrides,
  readConfigJson,
  patchConfig,
  profilesFrom,
  useProfile,
  applyProfileByName,
  chooseServerInteractive,
  createServerProfile,
  deleteServerProfile,
};
