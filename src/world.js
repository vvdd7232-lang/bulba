'use strict';

const { ruLabel, truncate } = require('./utils');

const HOSTILE_HINTS = new Set(['hostile']);
const ANIMAL_HINTS = new Set(['animal', 'water_creature']);

/** WorldScanner — снимок мира: инвентарь, игроки, мобы, блоки, время суток. */
class World {
  constructor({ mc, mcData, memory, planner, config, logger }) {
    this.mc = mc;
    this.mcData = mcData;
    this.memory = memory;
    this.planner = planner;
    this.config = config;
    this.logger = logger;
  }

  get bot() {
    return this.mc.bot;
  }

  get ready() {
    const bot = this.bot;
    return !!(bot && bot.entity && bot.world);
  }

  inventoryItems() {
    if (!this.ready) return [];
    try {
      return this.bot.inventory.items();
    } catch (_) {
      return [];
    }
  }

  inventoryCounts() {
    const map = new Map();
    for (const item of this.inventoryItems()) map.set(item.name, (map.get(item.name) || 0) + item.count);
    return map;
  }

  countItem(name) {
    return this.inventoryCounts().get(name) || 0;
  }

  /**
   * Инструменты в сумке, лучшие впереди.
   * Раньше порядок был «как в сумке»: бот с железной киркой в 30-м слоте
   * считал, что у него каменная, и снова шёл добывать железо. Теперь при
   * поиске «есть ли кирка» первым находится самый хороший инструмент.
   */
  tools() {
    const rank = (name) => {
      if (/^netherite_/.test(name)) return 6;
      if (/^diamond_/.test(name)) return 5;
      if (/^iron_/.test(name)) return 4;
      if (/^golden_/.test(name)) return 3;
      if (/^stone_/.test(name)) return 2;
      if (/^copper_/.test(name)) return 2;
      if (/^wooden_/.test(name)) return 1;
      return 0;
    };
    return this.inventoryItems()
      .filter((i) => /_(pickaxe|axe|shovel|sword|hoe)$/.test(i.name))
      .map((i) => ({ name: i.name, count: i.count, rank: rank(i.name) }))
      .sort((a, b) => b.rank - a.rank || a.name.localeCompare(b.name));
  }

  foods() {
    return this.inventoryItems()
      .filter((i) => this.mcData.foodsByName[i.name])
      .map((i) => ({
        name: i.name,
        count: i.count,
        points: this.mcData.foodsByName[i.name].foodPoints,
      }))
      .sort((a, b) => b.points - a.points);
  }

  isNight() {
    if (!this.ready) return false;
    try {
      const t = this.bot.time.timeOfDay;
      return t > 12500 && t < 23500;
    } catch (_) {
      return false;
    }
  }

  timeLabel() {
    if (!this.ready) return '?';
    return this.isNight() ? 'ночь' : 'день';
  }

  position() {
    if (!this.ready) return null;
    const p = this.bot.entity.position;
    return { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
  }

  entityType(entity) {
    const data = entity && this.mcData.entitiesByName[entity.name];
    return (data && data.type) || 'other';
  }

  entitiesByDistance({ types = null, radius = 32, limit = 12 } = {}) {
    if (!this.ready) return [];
    const origin = this.bot.entity.position;
    const result = [];
    for (const entity of Object.values(this.bot.entities)) {
      if (!entity || entity === this.bot.entity) continue;
      if (entity.name === 'item' || entity.name === 'experience_orb' || entity.name === 'arrow') continue;
      const type = this.entityType(entity);
      if (types && !types.has(type)) continue;
      const dist = entity.position.distanceTo(origin);
      if (dist > radius) continue;
      result.push({ name: entity.name, display: entity.displayName || ruLabel(entity.name), type, distance: Math.round(dist * 10) / 10, entity });
    }
    return result.sort((a, b) => a.distance - b.distance).slice(0, limit);
  }

  hostiles(radius = 20) {
    return this.entitiesByDistance({ types: HOSTILE_HINTS, radius });
  }

  animals(radius = 48) {
    return this.entitiesByDistance({ types: ANIMAL_HINTS, radius });
  }

  playersNear(radius = 64) {
    if (!this.ready) return [];
    const out = [];
    const origin = this.bot.entity.position;
    for (const [username, player] of Object.entries(this.bot.players || {})) {
      if (!player || username === this.bot.username) continue;
      if (!player.entity) continue;
      const dist = player.entity.position.distanceTo(origin);
      if (dist > radius) continue;
      out.push({ name: username, distance: Math.round(dist * 10) / 10 });
    }
    return out.sort((a, b) => a.distance - b.distance);
  }

  findBlockInstance(name) {
    if (!this.ready) return null;
    const id = this.mcData.blocksByName[name]?.id;
    if (id == null) return null;
    try {
      return this.bot.findBlock({ matching: id, maxDistance: 64 });
    } catch (_) {
      return null;
    }
  }

  /** Поиск блоков по именам; возвращает валидные блоки, отсортированные по расстоянию. */
  findBlocks(names, { radius = 48, count = 16, exposedOnly = false } = {}) {
    if (!this.ready) return [];
    const ids = names
      .map((n) => this.mcData.blocksByName[n]?.id)
      .filter((id) => id != null);
    if (ids.length === 0) return [];
    let positions = [];
    try {
      positions = this.bot.findBlocks({ matching: ids, maxDistance: radius, count: Math.min(count * 3, 96),
        useExtraInfo: exposedOnly ? (block) => require('./spatial').exposed(this.bot, block) : false });
    } catch (error) {
      this.logger?.debug('findBlocks: %s', error.message);
      return [];
    }
    const origin = this.bot.entity.position;
    const blocks = [];
    for (const pos of positions) {
      const block = this.bot.blockAt(pos);
      if (!block || block.type === 0) continue;
      if (/^(water|lava|air|cave_air|void_air)$/.test(block.name)) continue;
      blocks.push(block);
    }
    blocks.sort((a, b) => a.position.distanceTo(origin) - b.position.distanceTo(origin));
    return blocks.slice(0, count);
  }

  inventorySummary(limit = 24) {
    const counts = this.inventoryCounts();
    const items = [...counts.entries()]
      .map(([name, count]) => ({ name, count, label: ruLabel(name) }))
      .sort((a, b) => b.count - a.count)
      .slice(0, limit);
    let freeSlots = 0;
    try {
      freeSlots = this.bot.inventory.emptySlotCount();
    } catch (_) {
      freeSlots = 0;
    }
    return { items, freeSlots, types: counts.size };
  }

  /** Снимок состояния для инструментов и промптов. */
  snapshot(extra = {}) {
    if (!this.ready) {
      return {
        connected: false,
        note: 'Бот ещё не в игре',
        ...extra,
      };
    }
    const bot = this.bot;
    const inv = this.inventorySummary();
    const base = this.memory?.getBase() || null;
    const owner = this.memory?.getOwner() || null;
    return {
      connected: true,
      username: bot.username,
      position: this.position(),
      dimension: bot.game?.dimension || 'overworld',
      health: Math.round((bot.health || 0) * 10) / 10,
      food: Math.round((bot.food || 0) * 10) / 10,
      isNight: this.isNight(),
      heldItem: bot.heldItem ? { name: bot.heldItem.name, count: bot.heldItem.count } : null,
      inventory: inv.items,
      freeSlots: inv.freeSlots,
      tools: this.tools(),
      foods: this.foods(),
      players: this.playersNear(),
      hostiles: this.hostiles(20).map(({ name, distance }) => ({ name, distance })),
      animals: this.animals(32).map(({ name, distance }) => ({ name, distance })),
      base,
      owner: owner ? owner.name : null,
      following: this.mc.actions?.following || null,
      ...extra,
    };
  }

  /** Компактная строка состояния для системного промпта (экономит контекст). */
  compact(extra = {}) {
    if (!this.ready) return 'Бот не в игре (нет соединения).';
    const s = this.snapshot();
    const inv = s.inventory
      .slice(0, 20)
      .map((i) => `${i.name}×${i.count}`)
      .join(', ') || 'пусто';
    const players = s.players.length
      ? s.players.map((p) => `${p.name} ${p.distance}м`).join(', ')
      : 'никого рядом';
    const hostiles = s.hostiles.length
      ? s.hostiles.map((h) => `${h.name} ${h.distance}м`).join(', ')
      : 'нет';
    const animals = s.animals.length
      ? s.animals.slice(0, 4).map((a) => `${a.name} ${a.distance}м`).join(', ')
      : 'нет';
    const base = s.base ? `(${s.base.x},${s.base.y},${s.base.z})` : 'не задана';
    const task = extra.task ? ` | ЗАДАЧА: ${truncate(extra.task, 160)}` : '';
    return [
      `позиция (${s.position.x},${s.position.y},${s.position.z}) ${s.dimension}, ${s.isNight ? 'ночь' : 'день'}`,
      `hp ${s.health}/20, еда ${s.food}/20`,
      `в руке: ${s.heldItem ? s.heldItem.name : 'ничего'}`,
      `инвентарь (${s.freeSlots} свободных слотов): ${inv}`,
      `игроки: ${players}`,
      `враги: ${hostiles}`,
      `животные: ${animals}`,
      `база: ${base}`,
      `владелец: ${s.owner || 'неизвестен'}${task}`,
    ].join(' | ');
  }

  describePosition() {
    const p = this.position();
    return p ? `(${p.x}, ${p.y}, ${p.z})` : '?';
  }

  /** Ближайший безопасный блок для базы (для запоминания позиции). */
  currentBlockName() {
    if (!this.ready) return null;
    const p = this.bot.entity.position.offset(0, -1, 0).floored();
    const b = this.bot.blockAt(p);
    return b ? b.name : null;
  }
}

module.exports = { World };
