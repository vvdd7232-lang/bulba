'use strict';

/**
 * building.js — «где строить и что именно ставить».
 *
 * Здесь только чистая геометрия: никакого mineflayer, никаких блоков «в руке».
 * На вход — координаты и функция «что в этом блоке», на выход — список клеток.
 * Так это можно проверять офлайн, без сервера.
 */

const AIR = /^(air|cave_air|void_air)$/;
const SOFT = /^(short_grass|grass|tall_grass|fern|large_fern|snow|dead_bush|dandelion|poppy|blue_orchid|allium|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|wither_rose|torchflower|.*_tulip|.*_sapling|brown_mushroom|red_mushroom|pink_petals|leaf_litter|.*_carpet)$/;
const BAD = /(water|lava|ice|fire|magma|cactus|leaves|_log$|_stem$|.*_door$|.*_bed$)/;

const WALL_MATERIALS = [
  'oak_planks',
  'spruce_planks',
  'birch_planks',
  'stone_bricks',
  'cobblestone',
  'oak_log',
  'dirt',
];

/** Имя блока из «что у меня есть» — стены из того, чего много. */
function pickMaterial(counts) {
  let best = null;
  for (const name of WALL_MATERIALS) {
    const have = counts.get(name) || 0;
    if (have < 8) continue;
    if (!best || have > best.have) best = { name, have };
  }
  return best ? best.name : 'oak_planks';
}

function isReplaceable(name) {
  return AIR.test(name) || SOFT.test(name);
}

/**
 * Ищет ровную площадку рядом с центром: перепад не больше блока, сверху воздух.
 * Возвращает { origin, level, flat } или { error }.
 */
function findBuildSite({ center, size = 5, height = 3, radius = 14, step = 1, getBlock }) {
  if (!center || !getBlock) return { error: 'не знаю, где строить' };
  const side = Math.max(3, Number(size) || 5);
  const tall = Math.max(2, Number(height) || 3);
  const cx = Math.floor(center.x);
  const cy = Math.floor(center.y);
  const cz = Math.floor(center.z);

  const name = (x, y, z) => {
    const block = getBlock({ x, y, z });
    return block && block.name ? block.name : 'air';
  };

  // Уровень земли в колонке: самый верхний твёрдый блок в окне ±4.
  const groundOf = (x, z) => {
    for (let y = cy + 3; y >= cy - 6; y -= 1) {
      const block = name(x, y, z);
      if (!isReplaceable(block) && !BAD.test(block)) return y;
    }
    return null;
  };

  const stride = Math.max(1, Math.floor(Number(step) || 1));
  let best = null;
  for (let dx = -radius; dx <= radius; dx += stride) {
    for (let dz = -radius; dz <= radius; dz += stride) {
      const x0 = cx + dx;
      const z0 = cz + dz;
      const levels = [];
      let bad = false;
      for (let x = x0; x < x0 + side && !bad; x += 1) {
        for (let z = z0; z < z0 + side; z += 1) {
          const level = groundOf(x, z);
          if (level === null) {
            bad = true;
            break;
          }
          const ground = name(x, level, z);
          if (BAD.test(ground)) {
            bad = true;
            break;
          }
          levels.push(level);
        }
      }
      if (bad || levels.length === 0) continue;
      const min = Math.min(...levels);
      const max = Math.max(...levels);
      if (max - min > 1) continue; // склон — дом перекосит

      // Над землёй должно быть пусто: иначе дом уйдёт в гору или в дерево.
      const origin = { x: x0, y: max, z: z0 };
      let blocked = 0;
      for (let x = 0; x < side; x += 1) {
        for (let z = 0; z < side; z += 1) {
          for (let dy = 1; dy <= tall; dy += 1) {
            const block = name(x0 + x, max + dy, z0 + z);
            if (!isReplaceable(block)) blocked += 1;
          }
        }
      }
      if (blocked > 0) continue;

      // Ближе к центру — лучше: дом на краю радиуса искать долго,
      // а стоять он должен там, где бот живёт.
      const distance = Math.max(Math.abs(dx), Math.abs(dz)) * 1000 + Math.abs(dx) + Math.abs(dz);
      if (!best || distance < best.distance) {
        best = { origin, level: max, flat: max - min, distance };
      }
    }
  }
  if (!best) return { error: 'не нашёл ровного места рядом' };
  return { origin: best.origin, level: best.level, flat: best.flat, distance: Math.floor(best.distance / 1000) };
}

/**
 * Чертёж простого домика: пол не нужен (земля), стены в 3 блока, дверной проём
 * 1×2, плоская крыша. Всё ставится слоями снизу вверх — так, как это делает игрок.
 */
function shelterPlan({ origin, size = 5, height = 3, material = 'oak_planks', roofMaterial = null, torches = 0, doorSide = 'south' }) {
  if (!origin) return { error: 'нужны координаты места' };
  const side = Math.max(3, Math.min(Number(size) || 5, 9));
  const tall = Math.max(2, Math.min(Number(height) || 3, 5));
  const o = { x: Math.floor(origin.x), y: Math.floor(origin.y), z: Math.floor(origin.z) };
  const phases = [];

  // Дверной проём — по центру выбранной стены.
  const mid = Math.floor((side - 1) / 2);
  const door = { x: o.x + mid, y: o.y + 1, z: o.z + side - 1 };
  if (doorSide === 'north') {
    door.x = o.x + mid;
    door.z = o.z;
  } else if (doorSide === 'west') {
    door.x = o.x;
    door.z = o.z + mid;
  } else if (doorSide === 'east') {
    door.x = o.x + side - 1;
    door.z = o.z + mid;
  }
  const doorKeys = new Set([`${door.x},${door.y},${door.z}`, `${door.x},${door.y + 1},${door.z}`]);

  const walls = [];
  for (let dy = 1; dy <= tall; dy += 1) {
    const positions = [];
    for (let dx = 0; dx < side; dx += 1) {
      for (let dz = 0; dz < side; dz += 1) {
        const onEdge = dx === 0 || dz === 0 || dx === side - 1 || dz === side - 1;
        if (!onEdge) continue;
        const p = { x: o.x + dx, y: o.y + dy, z: o.z + dz };
        if (doorKeys.has(`${p.x},${p.y},${p.z}`)) continue;
        positions.push(p);
      }
    }
    if (positions.length) phases.push({ name: `стены (слой ${dy})`, block: material, positions });
    walls.push(...positions);
  }

  const roof = [];
  for (let dx = 0; dx < side; dx += 1) {
    for (let dz = 0; dz < side; dz += 1) {
      roof.push({ x: o.x + dx, y: o.y + tall + 1, z: o.z + dz });
    }
  }
  phases.push({ name: 'крыша', block: roofMaterial || material, positions: roof });

  // Факел ставится на пол (на блок земли под домом), поэтому внутри, а не
  // под крышей: подвесить его там не к чему.
  const lights = [];
  if (torches > 0) {
    lights.push({ x: o.x + mid, y: o.y + 1, z: o.z + mid });
    if (side >= 5 && torches > 1) lights.push({ x: o.x + mid, y: o.y + 1, z: o.z + 1 });
    phases.push({ name: 'свет', block: 'torch', positions: lights, optional: true });
  }

  return {
    id: 'shelter',
    name: `домик ${side}×${side}`,
    size: side,
    height: tall,
    origin: o,
    door,
    doorCells: [door, { x: door.x, y: door.y + 1, z: door.z }],
    inside: { x: o.x + mid, y: o.y + 1, z: o.z + mid },
    // Границы: от нижней клетки стены до крыши включительно.
    bounds: {
      min: { x: o.x, y: o.y + 1, z: o.z },
      max: { x: o.x + side - 1, y: o.y + tall + 1, z: o.z + side - 1 },
    },
    phases,
    total: walls.length + roof.length,
  };
}

module.exports = { findBuildSite, shelterPlan, pickMaterial, isReplaceable, WALL_MATERIALS };
