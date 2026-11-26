'use strict';

/**
 * Ручной ввод «за бота»: владелец может отправить в чат что угодно от имени Бульбы —
 * нужнее всего для регистрации на серверах с AuthMe (`/register`, `/login`),
 * а также для `/spawn`, `/home`, `/tpa` и любых других серверных команд.
 *
 * Форматы (и в консоли, и в игре):
 *   сказать <текст>   скажи <текст>   напиши <текст>   say <текст>
 *   !<текст>          ! /register пароль
 *   /<команда>        (в консоли — сразу серверная команда, в игре нужен «!»)
 *
 * Всё остальное («принеси 8 брёвен», «передай меч») — обычные просьбы, их перехватывать нельзя.
 */

const PREFIXES = [
  /^сказать\s+/i,
  /^скажи\s+/i,
  /^напиши\s+/i,
  /^скажи\s+в\s+чат\s+/i,
  /^say\s+/i,
  /^!/,
];

/** Команды, где второй «словом» обычно пароль: в логах его прячем. */
const SECRET_COMMAND = /^\/(register|reg|login|l|changepassword|cp|setpassword|passwd|password)\b/i;

/**
 * Возвращает текст, который надо отправить в чат как есть, либо null,
 * если это обычная просьба игрока (её разбирает агент).
 */
function parseManualChat(message) {
  const text = String(message == null ? '' : message).trim();
  if (!text) return null;
  if (text.startsWith('/')) return text; // серверная команда целиком
  for (const prefix of PREFIXES) {
    if (!prefix.test(text)) continue;
    const rest = text.replace(prefix, '').trim();
    if (!rest) return null;
    return rest;
  }
  return null;
}

/** «/register пароль» → «/register ***»: пароль не должен оседать в логах и памяти. */
function maskSecret(text) {
  const source = String(text == null ? '' : text).trim();
  if (!SECRET_COMMAND.test(source)) return source;
  const command = source.split(/\s+/)[0];
  return `${command} ***`;
}

module.exports = { parseManualChat, maskSecret, SECRET_COMMAND };
