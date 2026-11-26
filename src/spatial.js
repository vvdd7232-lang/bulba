'use strict';

/** Геометрия взаимодействий: стоять безопасно и видеть нужную грань, а не просто быть рядом. */
const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { isReplaceable } = require('./building');

const SIDES = [new Vec3(0, 1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1), new Vec3(0, -1, 0)];
const DANGER = /^(lava|fire|soul_fire|magma_block|cactus|campfire|soul_campfire|sweet_berry_bush|powder_snow|wither_rose|pointed_dripstone)$/;
const INTERACTIVE = /(^chest$|_chest$|_door$|_trapdoor$|_fence_gate$|furnace|crafting_table|barrel|hopper|dispenser|dropper|shulker_box|anvil|enchanting_table|lectern|stonecutter|loom|grindstone|cartography_table|smithing_table|brewing_stand)/;
const key = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
const vec = (p) => new Vec3(p.x, p.y, p.z);
const danger = (b) => !!b && DANGER.test(b.name);
const solid = (b) => !!b && b.boundingBox === 'block' && !danger(b) && !/water|lava/.test(b.name);
const clear = (b) => !!b && !danger(b) && !/water|lava/.test(b.name) &&
  (b.boundingBox === 'empty' || (Array.isArray(b.shapes) && b.shapes.length === 0));

function eye(bot, feet = bot.entity.position) {
  return vec(feet).offset(0, Number(bot.entity.eyeHeight) || 1.62, 0);
}

function bodyOverlaps(bot, target, feet = bot.entity.position) {
  const half = (Number(bot.entity.width) || 0.6) / 2;
  const height = Number(bot.entity.height) || 1.8;
  return feet.x + half > target.x && feet.x - half < target.x + 1 &&
    feet.z + half > target.z && feet.z - half < target.z + 1 &&
    feet.y < target.y + 1 && feet.y + height > target.y;
}

/** Отсутствующий чанк — препятствие, а не «воздух». Пол и два блока тела проверяются отдельно. */
function canStand(bot, p, avoid = null) {
  const feet = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
  if (avoid && (avoid.has(key(feet)) || avoid.has(key(feet.offset(0, 1, 0))))) return false;
  const floor = bot.blockAt(feet.offset(0, -1, 0));
  if (!solid(floor) || /leaves|_door$|_fence|_wall$/.test(floor.name)) return false;
  if (Array.isArray(floor.shapes) && !floor.shapes.some((s) => s[0] <= 0.5 && s[3] >= 0.5 && s[2] <= 0.5 && s[5] >= 0.5 && s[4] >= 0.99)) return false;
  if (!clear(bot.blockAt(feet)) || !clear(bot.blockAt(feet.offset(0, 1, 0)))) return false;
  // Не выбираем точку вплотную к лаве/кактусу: столкновение шире одной координаты.
  for (const side of SIDES.slice(1, 5)) {
    if (danger(bot.blockAt(feet.plus(side))) || danger(bot.blockAt(feet.plus(side).offset(0, -1, 0)))) return false;
  }
  return true;
}

/** Луч с учётом форм блоков. На фальшивом/минимальном мире используется консервативный обход вокселей. */
function visible(bot, from, to, expected) {
  const delta = to.minus(from);
  const length = delta.norm();
  if (length < 0.001) return false;
  if (bot.world && typeof bot.world.raycast === 'function') {
    try {
      const hit = bot.world.raycast(from, delta.scaled(1 / length), length + 0.025);
      return !!hit && key(hit.position) === key(expected);
    } catch (_) { return false; }
  }
  let previous = null;
  const n = Math.max(1, Math.ceil(length / 0.08));
  for (let i = 0; i <= n; i += 1) {
    const p = from.plus(delta.scaled(i / n));
    const k = key(p);
    const b = bot.blockAt(p.floored());
    if (!b) return false;
    if (k === key(expected)) return true;
    // Не пропускаем закрытую дверь/полублок из-за неполного bounding box.
    if (solid(b)) {
      const shapes = b.shapes || [[0, 0, 0, 1, 1, 1]];
      const rel = p.minus(p.floored());
      if (shapes.some((s) => rel.x >= s[0] && rel.x <= s[3] && rel.y >= s[1] && rel.y <= s[4] && rel.z >= s[2] && rel.z <= s[5])) return false;
    }
    previous = k;
  }
  return previous === key(expected);
}

/** Видимая поверхность для добычи; луч в центр блока за стеной больше не считается доступом. */
function digFaces(bot, block, feet = bot.entity.position, reach = 4.2) {
  if (!block || !block.position) return [];
  const from = eye(bot, feet);
  const center = block.position.offset(0.5, 0.5, 0.5);
  const result = [];
  for (const normal of SIDES) {
    const point = center.plus(normal.scaled(0.499));
    // Смотреть на обратную грань через сам блок нельзя.
    if (from.minus(point).dot(normal) < -0.02) continue;
    if (from.distanceTo(point) > reach) continue;
    if (visible(bot, from, point, block.position)) result.push({ point, normal });
  }
  return result.sort((a, b) => from.distanceTo(a.point) - from.distanceTo(b.point));
}

/** Только опоры с доступной гранью. Расстояние считается от глаз до точки клика. */
function placeFaces(bot, target, feet = bot.entity.position, reach = 4.2) {
  if (bodyOverlaps(bot, target, feet)) return [];
  const from = eye(bot, feet);
  const options = [];
  for (const face of SIDES) {
    const refPos = vec(target).minus(face);
    const ref = bot.blockAt(refPos);
    if (!solid(ref)) continue;
    const point = refPos.offset(0.5, 0.5, 0.5).plus(face.scaled(0.5));
    if (from.minus(point).dot(face) < -0.02 || from.distanceTo(point) > reach) continue;
    if (!visible(bot, from, point.plus(face.scaled(-0.002)), refPos)) continue;
    options.push({ ref, face, point, sneak: INTERACTIVE.test(ref.name),
      score: from.distanceTo(point) + (face.y === 1 ? -0.2 : 0) + (INTERACTIVE.test(ref.name) ? 2 : 0) });
  }
  return options.sort((a, b) => a.score - b.score);
}

function exposed(bot, block) {
  if (!block || !block.position) return false;
  return SIDES.some((d) => {
    const n = bot.blockAt(block.position.plus(d));
    return !!n && (clear(n) || isReplaceable(n.name));
  });
}

/**
 * Несколько пригодных рабочих точек вместо единственного GoalNear в стене.
 * Геометрия проверяется заранее; A* выбирает самый дешёвый доступный подход.
 */
function workPositions(bot, target, { mode = 'dig', reach = 4.2, avoid = null, limit = 24 } = {}) {
  const p = target.position || target;
  const me = bot.entity.position;
  const positions = [];
  const levels = [...new Set([Math.floor(me.y), p.y - 1, p.y, p.y - 2, p.y - 3, p.y - 4, p.y + 1])];
  for (const y of levels) {
    if (Math.abs(y - me.y) > 8) continue;
    for (let dx = -4; dx <= 4; dx += 1) {
      for (let dz = -4; dz <= 4; dz += 1) {
        const feet = new Vec3(p.x + dx + 0.5, y, p.z + dz + 0.5);
        if (!canStand(bot, feet, avoid)) continue;
        const usable = mode === 'place' ? placeFaces(bot, p, feet, reach) : digFaces(bot, target, feet, reach);
        if (usable.length === 0) continue;
        positions.push({ feet, score: me.distanceTo(feet) + Math.abs(me.y - feet.y) * 1.5 });
      }
    }
  }
  positions.sort((a, b) => a.score - b.score);
  // Сохраняем разные стороны: ближайшие 24 клетки только за одной стеной
  // лишают A* возможности обойти её с другой стороны.
  const buckets = new Map();
  for (const pos of positions) {
    const angle = Math.atan2(pos.feet.z - p.z - 0.5, pos.feet.x - p.x - 0.5);
    const group = Math.round(angle / (Math.PI / 2));
    if (!buckets.has(group)) buckets.set(group, []);
    buckets.get(group).push(pos);
  }
  const selected = [];
  while (selected.length < limit && [...buckets.values()].some((list) => list.length > 0)) {
    for (const list of buckets.values()) if (list.length > 0 && selected.length < limit) selected.push(list.shift().feet);
  }
  return selected.sort((a, b) => me.distanceTo(a) - me.distanceTo(b));
}

function workGoal(positions) {
  if (!positions || positions.length === 0) return null;
  const result = new goals.GoalCompositeAny(positions.map((p) => new goals.GoalBlock(p.x, p.y, p.z)));
  result.workPositions = positions;
  return result;
}

/** Сначала доступная поверхность и нижние брёвна; не начинаем с руды внутри скалы. */
function rankBlocks(bot, blocks, allowed = () => true) {
  const me = bot.entity.position;
  return blocks.filter((b) => b && b.position && allowed(b) && exposed(bot, b)).map((b) => {
    const distance = me.distanceTo(b.position);
    const here = distance < 6 && digFaces(bot, b).length > 0;
    const wood = /_(log|stem)$/.test(b.name);
    return { b, score: distance + Math.max(0, b.position.y - me.y - 1) * (wood ? 3 : 1.5) - (here ? 30 : 0) };
  }).sort((a, b) => a.score - b.score).map((v) => v.b);
}

module.exports = { SIDES, key, eye, danger, solid, clear, canStand, bodyOverlaps, visible, digFaces, placeFaces, exposed, workPositions, workGoal, rankBlocks };
