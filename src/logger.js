'use strict';

const util = require('util');

/** Простой структурированный логгер без внешних зависимостей. */

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

function timestamp() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function createLogger(level = 'info', scope = 'bulba') {
  const threshold = LEVELS[String(level).toLowerCase()] ?? LEVELS.info;

  function write(lvl, args) {
    if (LEVELS[lvl] < threshold) return;
    const prefix = `${timestamp()} [${lvl.toUpperCase().padEnd(5)}] [${scope}]`;
    const out = typeof console[lvl === 'debug' ? 'debug' : lvl] === 'function' ? console[lvl] : console.log;
    let text;
    try {
      text = util.format(...args);
    } catch (_) {
      text = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    }
    out(prefix, text);
  }

  return {
    level,
    debug: (...args) => write('debug', args),
    info: (...args) => write('info', args),
    warn: (...args) => write('warn', args),
    error: (...args) => write('error', args),
    child: (childScope) => createLogger(level, `${scope}:${childScope}`),
  };
}

module.exports = { createLogger, LEVELS };
