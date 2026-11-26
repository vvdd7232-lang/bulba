'use strict';

const { goals } = require('mineflayer-pathfinder');
const { FUELS, WOOD_ORDER } = require('./planner');
const { isReplaceable } = require('./building');
const spatial = require('./spatial');
const { Navigator } = require('./navigation');
const {
  CancelledError,
  Mutex,
  sleep,
  withTimeout,
  resolveItemName,
  resolveBlockName,
  ruLabel,
  errorMessage,
  truncate,
} = require('./utils');

const TOOL_TIER = { wooden: 1, stone: 2, golden: 2, iron: 3, diamond: 4, netherite: 5 };

const WEAPON_PRIORITY = [
  'netherite_sword',
  'diamond_sword',
  'iron_sword',
  'stone_sword',
  'golden_sword',
  'wooden_sword',
  'netherite_axe',
  'diamond_axe',
  'iron_axe',
  'stone_axe',
  'golden_axe',
  'wooden_axe',
];

const ANIMAL_NAMES = ['cow', 'pig', 'chicken', 'sheep', 'rabbit'];

class ActionError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'ActionError';
    this.details = details;
  }
}

/** Actions — все игровые действия Бульбы. Каждое действие защищено мьютексом. */
class Actions {
  constructor({ mc, world, planner, memory, mcData, config, logger }) {
    this.mc = mc;
    this.world = world;
    this.planner = planner;
    this.memory = memory;
    this.mcData = mcData;
    this.config = config;
    this.logger = logger;
    this.mutex = new Mutex();
    this.following = null;
    this._obtainStack = [];
    this._throwCalib = null; // калибровка направления броска (замеряется в игре)
    this.lastError = null;
    this._failedBlocks = new Map();
    this.navigation = new Navigator({ getBot: () => this.bot, config, logger,
      protectedBlock: (block) => this._homeProtected(block) });
  }

  get bot() {
    return this.mc.bot;
  }

  get connected() {
    return !!(this.mc.bot && this.mc.bot.entity && this.mc.bot.world);
  }

  _requireBot() {
    if (!this.connected) throw new ActionError('Я сейчас не в игре — нет соединения с сервером');
  }

  async _locked(token, fn) {
    this._requireBot();
    if (token) token.throwIfCancelled();
    const release = await this.mutex.acquire();
    const offCancel = token ? token.onCancel(() => this._stopMovement()) : null;
    try {
      if (token) token.throwIfCancelled();
      return await fn();
    } finally {
      if (offCancel) offCancel();
      release();
    }
  }

  /** Через что говорить игроку (ставит tools.execute из контекста агента). */
  setNotifier(fn) {
    this._notifyFn = typeof fn === 'function' ? fn : null;
  }

  /** Короткое сообщение в чат из середины действия (не чаще раза в 5 с). */
  notify(text) {
    if (!this._notifyFn || !text) return;
    const now = Date.now();
    if (this._lastNotify && this._lastNotify.text === text && now - this._lastNotify.at < 5000) return;
    this._lastNotify = { text, at: now };
    try {
      this._notifyFn(text);
    } catch (_) {
      /* чат не критичен */
    }
  }

  /** Для выживания: выполнить, только если бот свободен. */
  async runIfIdle(fn) {
    if (this.mutex.locked) return null;
    const release = this.mutex.tryAcquire();
    if (!release) return null;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  // ------------------------------------------------------------------ база

  _counts() {
    return this.world.inventoryCounts();
  }

  _countItem(name) {
    return this._counts().get(name) || 0;
  }

  /**
   * Какая порода дерева есть в этом месте. Дуб — не единственное дерево:
   * в берёзовой роще бессмысленно искать дуб и стоять с пустыми руками.
   * Сначала смотрим, что уже лежит в кармане, затем — что растёт вокруг.
   */
  detectWood(counts = null) {
    const inv = counts || this._counts();
    const cached = this._woodCache;
    // Поиск блоков вокруг — не бесплатный: повторяем его раз в 20 секунд.
    if (!cached || Date.now() - cached.at > 20000 || !cached.tally) {
      const names = [];
      for (const wood of WOOD_ORDER) {
        for (const suffix of ['_log', '_stem']) {
          const name = `${wood}${suffix}`;
          if (this.mcData.blocksByName[name]) names.push(name);
        }
      }
      const tally = new Map();
      let found = [];
      try {
        found = this.world.findBlocks(names, { radius: 48, count: 48 });
      } catch (_) {
        found = [];
      }
      for (const block of found) {
        const wood = String(block.name || '').replace(/_(log|stem)$/, '');
        if (!WOOD_ORDER.includes(wood)) continue;
        tally.set(wood, (tally.get(wood) || 0) + 1);
      }
      this._woodCache = { at: Date.now(), tally };
    }
    // Порода, которой много вокруг, но и та, что уже в кармане, весит больше:
    // из своих брёвен можно сразу крафтить, не бегая за ними по лесу.
    let chosen = null;
    let score = 0;
    for (const wood of WOOD_ORDER) {
      const nearby = this._woodCache.tally.get(wood) || 0;
      const inPocket = (inv.get(`${wood}_log`) || 0) + (inv.get(`${wood}_planks`) || 0) * 0.5;
      const total = nearby + inPocket * 3;
      if (total > score) {
        score = total;
        chosen = wood;
      }
    }
    if (!chosen) chosen = cached && cached.wood ? cached.wood : 'oak';
    this._woodCache.wood = chosen;
    if (score > 0) {
      const nearby = this._woodCache.tally.get(chosen) || 0;
      this.logger.debug('Порода дерева: %s (рядом стволов: %d, в сумке: %d)', chosen, nearby, inv.get(`${chosen}_log`) || 0);
    }
    return chosen;
  }

  _inventoryDelta(before) {
    const after = this._counts();
    const diff = [];
    for (const [name, count] of after.entries()) {
      const delta = count - (before.get(name) || 0);
      if (delta > 0) diff.push({ name, count: delta });
    }
    return diff;
  }

  _resolveItem(raw) {
    const name = resolveItemName(raw, this.mcData);
    if (!name) {
      throw new ActionError(`Не знаю предмет «${raw}». Назови по-английски, например: oak_log, cobblestone, stone_pickaxe`, {
        unknown: raw,
      });
    }
    return name;
  }

  _resolveBlock(raw) {
    const name = resolveBlockName(raw, this.mcData);
    if (!name) {
      throw new ActionError(`Не знаю блок «${raw}». Например: oak_log, stone, coal_ore`, { unknown: raw });
    }
    return name;
  }

  _stopMovement() {
    this.navigation.cancel('движение остановлено');
    if (!this.connected) return;
    try {
      this.bot.pathfinder.setGoal(null);
    } catch (_) {
      /* ignore */
    }
    try {
      if (this.bot.pathfinder.isMoving()) this.bot.pathfinder.stop();
    } catch (_) {
      /* ignore */
    }
    try {
      this.bot.clearControlStates();
    } catch (_) {
      /* ignore */
    }
    try {
      if (this.bot.collectBlock && typeof this.bot.collectBlock.cancelTask === 'function') {
        Promise.resolve(this.bot.collectBlock.cancelTask()).catch(() => {});
      }
    } catch (_) {
      /* ignore */
    }
    if (this.bot.targetDigBlock || this.bot.digging) {
      try {
        this.bot.stopDigging();
      } catch (_) {
        /* ignore */
      }
    }
  }

  // -------------------------------------------------------------- состояние

  async state(extra = {}) {
    if (!this.connected) {
      return { ok: true, connected: false, note: 'Бот не в игре (нет соединения)' };
    }
    const snap = this.world.snapshot(extra);
    return { ok: true, ...snap };
  }

  async findBlocks({ block, radius = 48, count = 12 }, token) {
    this._requireBot();
    const blockName = this._resolveBlock(block);
    const blocks = this.world.findBlocks([blockName], { radius, count });
    return {
      ok: true,
      block: blockName,
      found: blocks.map((b) => {
        const p = b.position;
        return {
          x: Math.floor(p.x),
          y: Math.floor(p.y),
          z: Math.floor(p.z),
          distance: Math.round(this.bot.entity.position.distanceTo(p) * 10) / 10,
        };
      }),
      note: blocks.length === 0 ? `Рядом (${radius} блоков) не видно ${ruLabel(blockName)}` : undefined,
    };
  }

  // ---------------------------------------------------------------- добыча

  async mineBlock({ block, count = 1, radius }, token) {
    const blockName = this._resolveBlock(block);
    const amount = Math.max(1, Math.min(Number(count) || 1, 128));
    return this._locked(token, async () => {
      const before = this._counts();
      this._lastDug = [];
      const blocks = this._rankMineTargets(this.world.findBlocks([blockName], {
        radius: Math.max(radius || this.config.actions.mineRadius, 16),
        count: Math.min(Math.max(amount * 3, 16), 64), exposedOnly: true,
      }));
      if (blocks.length === 0) {
        // Рядом пусто (например, бот стоит в пещере или в чистом поле) — не сдаёмся,
        // а идём искать: те же волны с расширением радиуса и вылазками, что у get_item.
        const gathered = this.planner.itemsFromBlock(blockName);
        if (gathered.length > 0) {
          const itemName = gathered[0];
          const had = this._countItem(itemName);
          this.logger.info('Рядом не вижу %s — иду искать в округе', ruLabel(blockName));
          this.notify(`Рядом ${ruLabel(blockName)} не вижу — иду искать в округе 🥔`);
          await this._mineFor(itemName, amount, token);
          const gained = this._countItem(itemName) - had;
          const received = this._inventoryDelta(before);
          const found = gained > 0 || received.length > 0;
          if (found) {
            return {
              ok: true,
              block: blockName,
              mined: Math.max(gained, 0),
              received,
              note: `Рядом не было — нашёл ${ruLabel(itemName)} в округе`,
            };
          }
        }
        throw new ActionError(`Рядом не вижу ${ruLabel(blockName)} — и в округе не нашлось`, {
          hint: 'скажи «explore» — пойду искать дальше',
        });
      }
      await this._ensureToolForBlocks([blockName], token);
      let mined = 0;
      let failStreak = 0;
      let lastError = null;
      // Сначала то, до чего достаём руками: игрок бьёт, а не идёт.
      const near = [];
      const far = [];
      for (const blockRef of blocks) {
        const fresh = this.bot.blockAt(blockRef.position);
        if (!fresh || fresh.type === 0 || !fresh.diggable) continue;
        if (this._inReach(fresh)) near.push(fresh);
        else far.push(blockRef);
      }
      if (near.length > 0) {
        const tNear = Date.now();
        await this._equipBestForBlock(near[0]);
        mined += await this._digInReach(near.slice(0, amount), token);
        this.logger.debug('Копание: %d блоков вплотную за %d мс', near.length, Date.now() - tNear);
      }
      for (const blockRef of far) {
        if (token) token.throwIfCancelled();
        if (mined >= amount) break;
        const fresh = this.bot.blockAt(blockRef.position);
        // canDigBlock() проверяет ещё и дальность (5.1 блока), поэтому для блоков
        // в отдалении он false — сначала подходим, потом бьём.
        if (!fresh || fresh.type === 0 || !fresh.diggable) continue;
        if (this._tooHigh(blockRef.position)) continue;
        let done = false;
        try {
          done = await this._digFar(fresh, token);
        } catch (error) {
          if (error instanceof CancelledError) throw error;
          lastError = error;
        }
        if (done) {
          mined += 1;
          failStreak = 0;
          if (mined < amount) mined += await this._clearCluster(fresh.name, token, Math.min(16, amount - mined));
        } else {
          failStreak += 1;
          this.logger.debug('Не смог добыть %s', fresh.name);
          if (failStreak >= 3) break;
        }
        await this._eatIfNeeded(token);
      }
      for (let frontier = 0; mined < amount && frontier < 12; frontier += 1) {
        const exposed = this._rankMineTargets(this.world.findBlocks([blockName], { radius: 7,
          count: Math.min(32, amount - mined + 4), exposedOnly: true })).filter((b) => this._inReach(b));
        if (!exposed.length) break;
        const dug = await this._digInReach(exposed.slice(0, amount - mined), token);
        if (!dug) break;
        mined += dug;
      }
      if (far.length > 0) this.logger.debug('Копание: %d блоков в отдалении — %d сломано', far.length, mined);
      if (mined === 0 && this._canDigDown([blockName])) {
        const dug = await this._digShaft(token, 5);
        if (dug > 0) {
          const retryBlocks = this.world.findBlocks([blockName], { radius: 24, count: Math.min(amount, 16) });
          for (const blockRef of retryBlocks) {
            if (token) token.throwIfCancelled();
            const fresh = this.bot.blockAt(blockRef.position);
            if (!fresh || fresh.type === 0 || !fresh.diggable) continue;
            try {
              if (await this._digFar(fresh, token)) mined += 1;
            } catch (error) {
              if (error instanceof CancelledError) throw error;
              lastError = error;
              this.logger.debug('Повторная добыча не удалась: %s', errorMessage(error));
            }
            if (mined >= amount) break;
          }
        }
      }
      // Собрать дропы: без этого «сломал» не значит «получил».
      if (this._lastDug && this._lastDug.length > 0) await this._sweepDrops(this._lastDug, token);
      await sleep(500);
      const received = this._inventoryDelta(before);
      const ok = mined > 0 || received.length > 0;
      if (ok) return { ok, block: blockName, mined, received };
      const reason = lastError ? truncate(errorMessage(lastError), 160) : 'не смог подойти к блоку';
      return {
        ok: false,
        block: blockName,
        mined,
        received,
        error: `Не получилось сломать ${ruLabel(blockName)}: ${reason}`,
        note: `Не получилось сломать ${ruLabel(blockName)}: ${reason}`,
      };
    });
  }

  /** Высокоуровневое «получи предмет»: крафт, добыча, охота — цепочка по плану. */
  async obtainItem({ item, count = 1, allowMining = true }, token) {
    const itemName = this._resolveItem(item);
    const goal = Math.max(1, Math.min(Number(count) || 1, 256));
    return this._locked(token, () => this._obtainItem(itemName, goal, allowMining, token));
  }

  async _obtainItem(itemName, goal, allowMining, token) {
    // Порода дерева — по месту: план «дубовое бревно» в берёзовом лесу
    // превращается в «берёзовое бревно», а не в бесконечные поиски дуба.
    try {
      const wood = this.detectWood();
      this.planner.setWood(wood);
      itemName = this.planner.withWood(itemName);
    } catch (_) {
      /* без подсказки породы работаем как раньше */
    }
    if (this._obtainStack.includes(itemName)) {
      throw new ActionError(`Зациклилась цепочка ресурсов на «${ruLabel(itemName)}»`);
    }
    if (this._obtainStack.length >= 6) throw new ActionError('Слишком глубокая цепочка крафта');
    this._obtainStack.push(itemName);
    try {
      let lastError = null;
      const attempts = 3;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        if (token) token.throwIfCancelled();
        const have = this._countItem(itemName);
        if (have >= goal) return { ok: true, item: itemName, have, label: ruLabel(itemName), attempts: attempt - 1 };
        await this._eatIfNeeded(token);
        await this._defendIfNeeded(token);

        const counts = this._counts();
        if (attempt > 1 && /(_log|_planks)$/.test(itemName) && this._woodCache) {
          // Первый заход не вышел — значит деревья не там, где мы думали.
          this._woodCache = null;
          const again = this.detectWood(counts);
          this.planner.setWood(again);
        }
        const tableAvailable = this._hasTableNearby(24);
        const plan = this.planner.plan(itemName, goal, counts, { allowMining, tableAvailable });
        if (!plan.ok) {
          throw new ActionError(`${plan.error}${plan.hint ? ` — ${plan.hint}` : ''}`, { item: itemName });
        }
        const logPlan = attempt === 1 ? this.logger.info.bind(this.logger) : this.logger.debug.bind(this.logger);
        logPlan('План [%s]: %s', ruLabel(itemName), this.planner.describePlan(plan.steps));
        try {
          for (const step of plan.steps) {
            if (token) token.throwIfCancelled();
            await this._executeStep(step, token);
          }
        } catch (error) {
          if (error instanceof CancelledError) throw error;
          lastError = error;
          this.logger.warn('План для %s прерван (%s), перепланирую', ruLabel(itemName), errorMessage(error));
          this._stopMovement();
        }
        await sleep(300);
        if (this._countItem(itemName) >= goal) {
          return {
            ok: true,
            item: itemName,
            have: this._countItem(itemName),
            label: ruLabel(itemName),
            attempts: attempt,
          };
        }
      }
      const have = this._countItem(itemName);
      throw new ActionError(
        `Не получилось получить ${ruLabel(itemName)}: есть ${have} из ${goal}` +
          (lastError ? ` — ${errorMessage(lastError)}` : ''),
        { item: itemName, have, goal },
      );
    } finally {
      this._obtainStack.pop();
    }
  }

  async _executeStep(step, token) {
    switch (step.type) {
      case 'mine':
        await this._mineFor(step.item, step.count, token);
        return;
      case 'craft':
        await this._craftStep(step, token);
        return;
      case 'place_table':
        await this._findOrPlaceTable(token);
        return;
      case 'hunt':
        await this._huntFor(step.count, step.animals, token);
        return;
      case 'place_furnace':
        await this._findOrPlaceFurnace(token);
        return;
      case 'smelt':
        await this._smeltStep(step, token);
        return;
      default:
        throw new ActionError(`Неизвестный шаг плана: ${step.type}`);
    }
  }

  async _mineFor(itemName, count, token, opts = {}) {
    const blockNames = this.planner.sourceBlocks(itemName);
    if (blockNames.length === 0) throw new ActionError(`Не знаю, где добыть ${ruLabel(itemName)}`);
    await this._ensureToolForBlocks(blockNames, token);

    const start = this._countItem(itemName);
    this._lastDug = [];
    const target = Math.max(1, Math.ceil(count));
    const cfg = this.config.actions;
    let radius = cfg.mineRadius;
    let waves = 0;
    let emptyWaves = 0;
    let searchTrips = 0;
    // Переходы в поисках ресурса дают дополнительные попытки: в чистом поле
    // деревьев рядом может не быть вообще, но в 60-100 блоках они есть.
    const maxWaves = () => 8 + searchTrips * 2;

    while (this._countItem(itemName) - start < target && waves < maxWaves()) {
      waves += 1;
      if (token) token.throwIfCancelled();
      await this._eatIfNeeded(token);
      await this._defendIfNeeded(token);

      const missing = target - (this._countItem(itemName) - start);
      let targets = this._rankMineTargets(this.world.findBlocks(blockNames, { radius,
        count: Math.min(48, missing + 12), exposedOnly: true }));

      if (targets.length === 0) {
        if (this._canDigDown(blockNames) && emptyWaves === 0) {
          const buried = this.world.findBlocks(blockNames, { radius: Math.min(radius, 32), count: 3 });
          this._shaftToward = buried[0] ? buried[0].position : null;
          const dug = await this._digShaft(token, 3);
          if (dug > 0) { await this._sweepDrops(this._lastDug, token); continue; }
        }
        emptyWaves += 1;
        if (emptyWaves >= 2) {
          if (searchTrips >= 3) break; // три вылазки — и правда нигде нет
          searchTrips += 1;
          const distance = 40 + searchTrips * 20;
          this.logger.info('Не вижу %s рядом — иду искать дальше (%d блоков)', ruLabel(itemName), distance);
          this.notify(`Рядом ${ruLabel(itemName)} не вижу — иду искать подальше (${distance} блоков) 🥔`);
          await this._exploreInternal(distance, token);
          emptyWaves = 0;
          radius = cfg.mineRadius; // на новом месте смотрим сначала ближнюю зону
          continue;
        }
        radius = Math.min(cfg.maxMineRadius, radius + 24);
        continue;
      }

      // Текущий ствол/жила раскрывается после каждого сломанного блока.
      // Слепой findFromVein возвращал также спрятанные за стеной и кроной клетки.
      const beforeWave = this._countItem(itemName);
      let tries = 0;
      let failStreak = 0;
      // Сначала бьём то, до чего достаём с места: без pathfinder и без пауз.
      const near = [];
      const far = [];
      for (const blockRef of targets) {
        const fresh = this.bot.blockAt(blockRef.position);
        if (!fresh || fresh.type === 0 || !fresh.diggable) continue;
        if (this._inReach(fresh)) near.push(fresh);
        else far.push(blockRef);
      }
      let dugThisWave = 0;
      if (near.length > 0) {
        await this._equipBestForBlock(near[0]);
        dugThisWave += await this._digInReach(near.slice(0, missing), token);
      }
      for (const blockRef of far) {
        if (dugThisWave >= missing) break;
        if (token) token.throwIfCancelled();
        if (this._countItem(itemName) - start >= target) break;
        if (tries >= 14) break;
        tries += 1;
        const fresh = this.bot.blockAt(blockRef.position);
        // canDigBlock() проверяет ещё и дальность (5.1 блока), поэтому для блоков
        // в отдалении он false — сначала подходим, потом бьём.
        if (!fresh || fresh.type === 0 || !fresh.diggable) continue;
        // Висит высоко над головой (верхушка дерева, потолок): пешком туда не дойти,
        // а pathfinder будет думать 12 секунд. Такое пропускаем — как игрок без лесов.
        if (this._tooHigh(blockRef.position)) continue;
        let done = false;
        try {
          done = await this._digFar(fresh, token);
        } catch (error) {
          if (error instanceof CancelledError) throw error;
          this.logger.debug('Блок %s пропущен: %s', fresh.name, errorMessage(error));
        }
        if (done) {
          dugThisWave += 1;
          failStreak = 0;
          if (dugThisWave < missing) dugThisWave += await this._clearCluster(fresh.name, token, Math.min(16, missing - dugThisWave));
        } else {
          failStreak += 1;
          if (failStreak >= 2) break; // блоки закопаны/недостижимы — сменим тактику
        }
        await this._eatIfNeeded(token);
      }

      // Подбираем выпавшее: предмет лежит в ямке, а подбирается только вплотную.
      if (this._lastDug && this._lastDug.length > 0) {
        await this._sweepDrops(this._lastDug, token);
      }
      // Даём время подобрать дропы, но не ждём впустую: как только счёт вырос — идём дальше.
      for (let i = 0; i < 8; i += 1) {
        await sleep(150);
        if (this._countItem(itemName) - start >= target) break;
        if (this._countItem(itemName) > beforeWave) break;
      }
      if (this._countItem(itemName) - start >= target) break;

      // Камень и руда часто закопаны: если блоки видны, но не добываются — копаем шахту.
      if (this._countItem(itemName) === beforeWave && this._canDigDown(blockNames) && waves >= 1) {
        const dug = await this._digShaft(token, 6);
        if (dug > 0) {
          this.logger.info('Прокопал шахту вниз на %d блоков ради %s', dug, ruLabel(itemName));
          radius = Math.max(16, cfg.mineRadius - 16);
          continue;
        }
      }
      radius = Math.min(cfg.maxMineRadius, radius + 16);
    }

    const gained = this._countItem(itemName) - start;
    if (gained <= 0) {
      // Дерево: нужной породы рядом нет — берём ту, что растёт под рукой.
      // Планировщик на следующей попытке сам учтёт замену (доски/палки взаимозаменяемы).
      if (!opts.substituted && this.planner.familyOf(itemName) === 'logs') {
        const alternative = this.planner
          .familyCandidates(itemName, new Map())
          .filter((name) => name !== itemName && this.world.findBlocks(this.planner.sourceBlocks(name), { radius: 64, count: 1 }).length > 0)
          .shift();
        if (alternative) {
          this.logger.info('Породы «%s» рядом нет — добываю %s', ruLabel(itemName), ruLabel(alternative));
          try {
            return await this._mineFor(alternative, count, token, { substituted: true });
          } catch (err) {
            // замена не вышла — говорим про то, что просили, а не про подмену
            this.logger.info('Замена «%s» не удалась: %s', ruLabel(alternative), errorMessage(err));
          }
        }
      }
      throw new ActionError(
        `Не нашёл, где добыть ${ruLabel(itemName)}: обыскал округу, подходящих блоков нет`,
        { hint: 'скажи «explore» — пойду искать дальше' },
      );
    }
    return gained;
  }

  /** Запретить копать вниз на время: рядом была лава, второй раз не лезем. */
  setDigDownBan(ms) {
    this._digDownBannedUntil = Date.now() + Math.max(0, Number(ms) || 0);
  }

  /**
   * Достаёт ли бот до блока прямо сейчас — тогда не надо никуда идти,
   * живой игрок просто бьёт. Это главный ускоритель копания: pathfinder
   * к каждому бревну/камню стоил по 10+ секунд.
   */
  _interactionReach() {
    return Math.max(2, Math.min(Number((this.config.navigation || {}).interactionReach) || 4.2, 4.2));
  }

  _inReach(block) {
    return !!(this.bot && this.bot.entity && block && spatial.digFaces(this.bot, block, this.bot.entity.position, this._interactionReach()).length > 0);
  }

  _homeProtected(block) {
    if (!block || !block.position) return false;
    // База не должна превращаться в ближайший «карьер дерева/булыжника».
    for (const name of ['shelter', 'shelter_build']) {
      const fact = this.memory && this.memory.getFact ? this.memory.getFact(name) : null;
      const home = fact && (fact.value || fact);
      if (!home || !home.origin || !home.size) continue;
      const p = block.position;
      const o = home.origin;
      if (p.x >= o.x && p.x < o.x + home.size && p.z >= o.z && p.z < o.z + home.size &&
          p.y >= o.y && p.y <= o.y + (home.height || 3) + 1) return true;
    }
    return false;
  }

  _mineProtected(block) {
    if (this._homeProtected(block)) return true;
    const movements = this.bot && this.bot.pathfinder && this.bot.pathfinder.movements;
    return !!(movements && (movements.exclusionAreasBreak || []).some((fn) => fn(block) >= 100));
  }

  _safeMine(block) {
    if (!block || !block.position || !block.diggable || this._mineProtected(block) || spatial.danger(block)) return false;
    const me = this.bot.entity.position.floored();
    const p = block.position;
    // Опорный блок под собой не трогаем обычной добычей; для шахты есть лестничный спуск.
    if (p.x === me.x && p.z === me.z && p.y === me.y - 1) return false;
    if (/chest|furnace|barrel|shulker_box|_bed$|_door$|crafting_table/.test(block.name)) return false;
    return !spatial.SIDES.some((d) => {
      const n = this.bot.blockAt(p.plus(d));
      return !!n && /^(lava|water|fire|soul_fire)$/.test(n.name);
    });
  }

  _blockStamp(p) {
    return [p, ...spatial.SIDES.map((d) => new (require('vec3').Vec3)(p.x, p.y, p.z).plus(d))]
      .map((point) => { const at = this.bot.blockAt(new (require('vec3').Vec3)(point.x, point.y, point.z)); return at ? `${at.name}:${at.stateId || 0}` : '?'; }).join('|');
  }

  _blockCooling(p, mode = 'dig') {
    const k = `${mode}:${spatial.key(p)}`;
    const bad = this._failedBlocks.get(k);
    if (!bad) return false;
    if (Date.now() >= bad.until || this.bot.entity.position.distanceTo(bad.from) >= 12 || this._blockStamp(p) !== bad.stamp) {
      this._failedBlocks.delete(k);
      return false;
    }
    return true;
  }

  _rememberBlockFailure(p, mode, reason) {
    if (this._failedBlocks.size >= 128) this._failedBlocks.delete(this._failedBlocks.keys().next().value);
    this._failedBlocks.set(`${mode}:${spatial.key(p)}`, { stamp: this._blockStamp(p), from: this.bot.entity.position.clone(),
      until: Date.now() + (Number((this.config.navigation || {}).blockRetryMs) || 30000), reason });
    this.logger.debug('Подход к блоку (%d,%d,%d): %s — временно беру другую цель', p.x, p.y, p.z, reason);
  }

  _rankMineTargets(blocks) {
    return spatial.rankBlocks(this.bot, blocks, (block) => this._safeMine(block) && !this._blockCooling(block.position));
  }

  async _approachBlock(target, token, { mode = 'dig', avoid = null, reach = this._interactionReach() } = {}) {
    const p = target.position || target;
    const ready = () => mode === 'place' ? spatial.placeFaces(this.bot, p, this.bot.entity.position, reach).length > 0 :
      spatial.digFaces(this.bot, this.bot.blockAt(new (require('vec3').Vec3)(p.x, p.y, p.z)), this.bot.entity.position, reach).length > 0;
    if (ready()) return true;
    if (this._blockCooling(p, mode)) return false;
    // Запас до края досягаемости: pathfinder останавливается не обязательно
    // в центре клетки. Если на её краю грань всё же закрыта — сменяем клетку.
    let spots = spatial.workPositions(this.bot, target, { mode, avoid, reach: Math.max(2, reach - 0.3) });
    if (!spots.length) spots = spatial.workPositions(this.bot, target, { mode, avoid, reach });
    if (spots.length === 0) { this._rememberBlockFailure(p, mode, 'нет безопасной точки с видимой гранью'); return false; }
    const budget = Math.min(Number(this.config.actions.pathTimeoutMs) || 20000,
      Number((this.config.navigation || {}).approachTimeoutMs) || 20000);
    const deadline = Date.now() + budget;
    let reason = 'грань недоступна';
    for (let attempt = 0; attempt < 3 && spots.length && Date.now() < deadline; attempt += 1) {
      const travel = await this._travelTo(spatial.workGoal(spots), Math.max(1, deadline - Date.now()), token,
        mode === 'place' ? 'подход к грани для стройки' : 'подход к видимой поверхности', { validate: ready, workGoal: true });
      if (travel.ok && ready()) {
        this._failedBlocks.delete(`${mode}:${spatial.key(p)}`);
        return true;
      }
      reason = travel.reason || reason;
      if (reason !== 'bad_stance') break;
      const bad = spatial.key(this.bot.entity.position);
      spots = spots.filter((spot) => spatial.key(spot) !== bad);
    }
    this._rememberBlockFailure(p, mode, reason);
    return false;
  }

  /** Взять в руку лучший инструмент под эти блоки (один раз, а не на каждый блок). */
  async _equipBestForBlock(block) {
    if (!block || !this.bot.tool) return;
    try {
      // equipForBlock сам не дёргает руку зря: ставит лучший инструмент,
      // и только если он быстрее того, что уже в руке.
      await this.bot.tool.equipForBlock(block, { requireHarvest: true, getFromChest: false, maxTools: 1 });
    } catch (error) {
      this.logger.debug('Инструмент не сменил: %s', errorMessage(error));
    }
  }

  /**
   * Ломает блоки, до которых дотягивается, без pathfinder и без ожидания
   * дропа после каждого блока. Возвращает сколько сломано.
   */
  async _digInReach(blocks, token) {
    let dug = 0;
    let lastType = null;
    this._lastDug = this._lastDug || [];
    for (const block of blocks) {
      if (token) token.throwIfCancelled();
      const fresh = this.bot.blockAt(block.position);
      if (!fresh || fresh.type === 0 || fresh.name !== block.name || !this._safeMine(fresh)) continue;
      if (!this._inReach(fresh)) continue;
      // Смена породы (дерево → камень) — сразу меняем инструмент в руке.
      if (fresh.name !== lastType) {
        await this._equipBestForBlock(fresh);
        lastType = fresh.name;
      }
      try {
        const t0 = Date.now();
        let estimate = 0;
        try {
          estimate = Math.round(this.bot.digTime(fresh));
        } catch (_) {
          /* не в игре */
        }
        const hand = this.bot.heldItem ? this.bot.heldItem.name : 'рука';
        await withTimeout(this.bot.dig(fresh), 15000, 'удар по блоку');
        if (token) token.throwIfCancelled();
        const after = this.bot.blockAt(fresh.position);
        if (!after || after.type === fresh.type) { this._rememberBlockFailure(fresh.position, 'dig', !after ? 'участок мира пропал из загрузки' : 'сервер оставил блок на месте'); continue; }
        dug += 1;
        this._lastDug.push({ x: fresh.position.x, y: fresh.position.y, z: fresh.position.z });
        this.logger.debug(
          'Сломал %s за %d мс (оценка %d, %s, без ходьбы)',
          fresh.name,
          Date.now() - t0,
          estimate,
          hand,
        );
      } catch (error) {
        if (token) token.throwIfCancelled();
        if (error instanceof CancelledError) throw error;
        this.logger.debug('%s не поддался: %s', fresh.name, errorMessage(error));
        this._rememberBlockFailure(fresh.position, 'dig', errorMessage(error));
      }
    }
    return dug;
  }

  /**
   * Подойти к блоку и сломать его.
   *
   * Раньше это делал collectBlock, и он падал с «There are no defined chest
   * locations!», как только сумка заполнялась: библиотека пытается выгрузить
   * лишнее в сундук, а сундуков у бота нет — и добыча молча отменялась.
   * Здесь всё прозрачно: подошли, взяли инструмент, ударили.
   */
  async _digFar(blockRef, token) {
    if (!this.connected || !this.bot.entity) return false;
    const { Vec3 } = require('vec3');
    const pos = blockRef.position || blockRef;
    const target = new Vec3(pos.x, pos.y, pos.z);
    const fresh = () => this.bot.blockAt(target);
    const first = fresh();
    if (!first || first.type === 0 || !first.diggable) return false;

    if (!this._safeMine(first)) return false;
    if (!(await this._approachBlock(first, token))) return false;
    const now = fresh();
    // Воздух/другая порода после подхода — не наш «сломанный» блок.
    if (!now || now.name !== first.name || !this._safeMine(now) || !this._inReach(now)) return false;
    await this._equipBestForBlock(now);
    try {
      const t0 = Date.now();
      await withTimeout(this.bot.dig(now), 15000, 'удар по блоку');
      if (token) token.throwIfCancelled();
      const after = fresh();
      if (!after || after.type === now.type) { this._rememberBlockFailure(target, 'dig', !after ? 'участок мира пропал из загрузки' : 'сервер оставил блок на месте'); return false; }
      this.logger.debug('Сломал %s за %d мс (подошёл)', now.name, Date.now() - t0);
      this._lastDug = this._lastDug || [];
      this._lastDug.push({ x: target.x, y: target.y, z: target.z });
      return true;
    } catch (error) {
      if (token) token.throwIfCancelled();
      if (error instanceof CancelledError) throw error;
      this.logger.debug('%s не поддался: %s', now.name, errorMessage(error));
      this._rememberBlockFailure(target, 'dig', errorMessage(error));
      return false;
    }
  }

  /**
   * Собрать то, что выпало: после удара предмет лежит в ямке, а подбирается
   * он только вплотную. Без этого бот «сломал 16 брёвен», а в сумке ноль.
   */
  async _sweepDrops(positions, token) {
    const list = Array.isArray(positions) ? positions : this._lastDug || [];
    if (list.length === 0 || !this.bot.entity) return 0;
    const { Vec3 } = require('vec3');
    const cells = list.map((p) => new Vec3(p.x + 0.5, p.y + 0.5, p.z + 0.5));
    // Предметы ищем вокруг сломанных клеток: они уже упали на землю,
    // и идти надо к ним, а не в пустую клетку, где блока больше нет.
    const drops = () =>
      Object.values(this.bot.entities || {}).filter(
        (e) => e && e.name === 'item' && e.position && cells.some((c) => e.position.distanceTo(c) < 7),
      );
    const before = new Map(this._counts());
    const failed = new Set();
    const deadline = Date.now() + 6000;
    for (let attempt = 0; attempt < 8 && Date.now() < deadline; attempt += 1) {
      if (token) token.throwIfCancelled();
      const items = drops().filter((e) => e.position.y > this.bot.entity.position.y - 6 && !failed.has(e.id))
        .sort((a, b) => a.position.distanceTo(this.bot.entity.position) - b.position.distanceTo(this.bot.entity.position));
      if (items.length === 0) break;
      const item = items[0];
      // Не лезем за ещё падающим верхним бревном: ждём, пока дроп опустится.
      if (item.position.y > this.bot.entity.position.y + 1.8 && !item.onGround) { await sleep(250); continue; }
      const target = item.position.clone();
      try {
        // GoalNear(1) разрешал остановку в соседней клетке: по координатам
        // "дошёл", а до предмета на дальнем краю ещё слишком далеко.
        const travel = await this._travelTo(new goals.GoalBlock(target.x, target.y, target.z),
          Math.min(2500, Math.max(1, deadline - Date.now())), token, 'подбор дропа');
        if (!travel.ok) { failed.add(item.id); continue; }
      } catch (error) {
        if (token) token.throwIfCancelled();
        if (error instanceof CancelledError) throw error;
        this._stopMovement(); failed.add(item.id); continue;
      }
      for (let i = 0; i < 10 && drops().some((e) => e.id === item.id) && Date.now() < deadline; i += 1) {
        if (token) token.throwIfCancelled();
        await sleep(100);
      }
      if (drops().some((e) => e.id === item.id)) failed.add(item.id);
    }
    const picked = this._inventoryDelta(before).reduce((sum, entry) => sum + entry.count, 0);
    if (picked > 0) this.logger.debug('Подобрал предметов: %d, у %d сломанных клеток', picked, list.length);
    return picked;
  }

  /**
   * Блок висит над головой, и пешком до него не добраться (крона, потолок).
   * Такой пропускаем: за ним бот будет минут пять бегать под деревом.
   */
  _tooHigh(pos) {
    const block = this.bot.blockAt(new (require('vec3').Vec3)(pos.x, pos.y, pos.z));
    return this._blockCooling(pos) || (!this._inReach(block) && pos.y > this.bot.entity.position.y + 5);
  }

  /**
   * Дойти до одного блока и выгрести всё, до чего достаёшь с этого места.
   * Так делает игрок: подошёл к дереву — свалил ствол, а не бегал к каждому
   * бревну отдельно.
   */
  async _clearCluster(blockName, token, limit = 16) {
    const refs = this._rankMineTargets(this.world.findBlocks([blockName], { radius: 6, count: limit, exposedOnly: true }));
    const near = [];
    for (const ref of refs) {
      const fresh = this.bot.blockAt(ref.position);
      if (!fresh || fresh.type === 0 || !fresh.diggable) continue;
      if (this._inReach(fresh)) near.push(fresh);
    }
    if (near.length === 0) return 0;
    const t0 = Date.now();
    await this._equipBestForBlock(near[0]);
    const dug = await this._digInReach(near, token);
    if (dug > 0) {
      this.logger.debug('Куст %s: %d блоков за %d мс', blockName, dug, Date.now() - t0);
    }
    return dug;
  }

  /** Можно ли копать вниз ради камня/руды (не под собой в лаву, не дерево). */
  _canDigDown(blockNames) {
    if (!this.connected) return false;
    if (this._digDownBannedUntil && Date.now() < this._digDownBannedUntil) return false;
    return blockNames.some((n) => n === 'stone' || /_ore$/.test(n));
  }

  /** Выбирает направление лестничного спуска (чтобы бот всегда мог вылезти обратно). */
  _stairDirection(pos) {
    const candidates = [{ x: 1, z: 0 }, { x: -1, z: 0 }, { x: 0, z: 1 }, { x: 0, z: -1 }];
    const target = this._shaftToward;
    candidates.sort((a, b) => {
      const score = (d) => (target ? Math.hypot(pos.x + d.x - target.x, pos.z + d.z - target.z) : 0) -
        (this._shaftDir && d.x === this._shaftDir.x && d.z === this._shaftDir.z ? 0.4 : 0);
      return score(a) - score(b);
    });
    for (const dir of candidates) {
      const landing = pos.offset(dir.x, -1, dir.z);
      const support = this.bot.blockAt(landing.offset(0, -1, 0));
      if (!spatial.solid(support)) continue;
      let safe = true;
      for (const point of [landing, landing.offset(0, 1, 0), landing.offset(0, 2, 0)]) {
        const block = this.bot.blockAt(point);
        if (!block || spatial.danger(block) || /^(water|lava|bedrock)$/.test(block.name) || this._mineProtected(block)) { safe = false; break; }
        if (!spatial.clear(block) && !this._safeMine(block)) { safe = false; break; }
      }
      if (safe) { this._shaftDir = dir; return dir; }
    }
    return null;
  }

  /** Точка в стороне от угрозы: куда отойти. */
  _awayFrom(position, distance = 12) {
    const me = this.bot.entity.position;
    const dx = me.x - position.x;
    const dz = me.z - position.z;
    const len = Math.hypot(dx, dz) || 1;
    return {
      x: Math.floor(me.x + (dx / len) * distance),
      y: Math.floor(me.y),
      z: Math.floor(me.z + (dz / len) * distance),
    };
  }

  /**
   * Отходит с клетки, на которой стоит (чтобы поставить туда блок).
   * Выбирает несколько загруженных безопасных клеток и проверяет пересечение тела.
   */
  async _stepAside(target, token) {
    if (!this.connected) return false;
    const { Vec3 } = require('vec3');
    const me = this.bot.entity.position;
    const avoid = new Set([spatial.key(target)]);
    const spots = [];
    for (let dx = -2; dx <= 2; dx += 1) for (let dz = -2; dz <= 2; dz += 1) {
      const p = new Vec3(Math.floor(me.x) + dx + 0.5, Math.floor(me.y), Math.floor(me.z) + dz + 0.5);
      if (spatial.canStand(this.bot, p, avoid) && !spatial.bodyOverlaps(this.bot, target, p)) spots.push(p);
    }
    spots.sort((a, b) => me.distanceTo(a) - me.distanceTo(b));
    if (spots.length === 0) return false;
    const travel = await this._travelTo(spatial.workGoal(spots.slice(0, 12)), 6000, token, 'освободить клетку стройки');
    return travel.ok && !spatial.bodyOverlaps(this.bot, target);
  }

  /**
   * Копает лестничный спуск (а не вертикальную яму — из неё бот не выберется).
   * Возвращает число сломанных блоков.
   */
  async _digShaft(token, depth = 6) {
    if (this._digDownBannedUntil && Date.now() < this._digDownBannedUntil) return 0;
    let dug = 0;
    for (let i = 0; i < depth; i += 1) {
      if (token) token.throwIfCancelled();
      const pos = this.bot.entity.position.floored();
      const dir = this._stairDirection(pos);
      if (!dir) break;
      const stepPos = pos.offset(dir.x, 0, dir.z);
      const stepFloor = stepPos.offset(0, -1, 0);
      let blocked = false;
      for (const blockPos of [stepPos.offset(0, 1, 0), stepPos, stepFloor]) {
        const block = this.bot.blockAt(blockPos);
        if (!block) {
          blocked = true;
          break;
        }
        if (/^(air|cave_air|void_air)$/.test(block.name)) continue;
        if (block.name === 'bedrock' || /water|lava/.test(block.name)) {
          blocked = true;
          break;
        }
        try {
          await this._equipBestForBlock(block);
          await withTimeout(this.bot.dig(block), 15000, 'копание ступени');
          if (token) token.throwIfCancelled();
          const afterDig = this.bot.blockAt(blockPos);
          if (!afterDig || afterDig.type === block.type) { blocked = true; break; }
          dug += 1;
          this._lastDug = this._lastDug || [];
          this._lastDug.push({ x: blockPos.x, y: blockPos.y, z: blockPos.z });
        } catch (error) {
          if (error instanceof CancelledError) throw error;
          this.logger.debug('Ступень не поддалась: %s', errorMessage(error));
          blocked = true;
          break;
        }
      }
      if (blocked) break;
      // Спускаемся на выкопанную ступеньку.
      try {
        const travel = await this._travelTo(new goals.GoalBlock(stepFloor.x, stepFloor.y, stepFloor.z), 8000, token, 'шаг по лестнице вниз');
        if (!travel.ok) break;
      } catch (error) {
        if (error instanceof CancelledError) throw error;
        this.logger.debug('Не спустился на ступень: %s', errorMessage(error));
        this._stopMovement();
        break;
      }
      await sleep(250);
      const after = this.bot.entity.position.floored();
      if (after.y >= pos.y) break; // не спустились — дальше нет смысла
    }
    this._shaftDir = null;
    return dug;
  }

  async _ensureToolForBlocks(blockNames, token) {
    for (const blockName of blockNames) {
      const block = this.mcData.blocksByName[blockName];
      if (!block || !block.harvestTools || Object.keys(block.harvestTools).length === 0) continue;
      const toolNames = Object.keys(block.harvestTools)
        .map((id) => this.mcData.items[Number(id)]?.name || this.mcData.items[id]?.name)
        .filter(Boolean)
        .sort((a, b) => (TOOL_TIER[a.split('_')[0]] || 99) - (TOOL_TIER[b.split('_')[0]] || 99));
      if (toolNames.some((t) => this._countItem(t) > 0)) continue;

      // Берём минимально достаточный инструмент (деревянная/каменная кирка для камня),
      // а не самый крутой: «алмазная кирка ради камня» — это бесконечная лестница цепочек.
      const tierOf = (name) => TOOL_TIER[name.split('_')[0]] || 99;
      const minTier = Math.min(...toolNames.map(tierOf));
      const candidates = toolNames.filter((t) => tierOf(t) <= minTier + 1);

      // и только те, которые планировщик реально может сделать без цикла
      const feasible = [];
      for (const toolName of candidates) {
        if (this._obtainStack.includes(toolName)) continue; // этот инструмент сейчас и добываем
        let plan = null;
        try {
          plan = this.planner.plan(toolName, 1, this._counts(), { allowMining: true });
        } catch (_) {
          plan = null;
        }
        if (plan && plan.ok) feasible.push({ toolName, steps: plan.steps.length, tier: tierOf(toolName) });
      }
      if (feasible.length === 0) {
        throw new ActionError(
          `Нечем добыть ${ruLabel(blockName)}: нужен инструмент (${toolNames.map((t) => ruLabel(t)).join(' / ')}) и сделать его не из чего`,
          { block: blockName },
        );
      }
      feasible.sort((a, b) => a.tier - b.tier || a.steps - b.steps);

      let lastError = null;
      let crafted = false;
      for (const { toolName } of feasible.slice(0, 3)) {
        try {
          await this._obtainItem(toolName, 1, true, token);
          if (this._countItem(toolName) > 0) {
            crafted = true;
            break;
          }
        } catch (error) {
          if (error instanceof CancelledError) throw error;
          lastError = error;
        }
      }
      if (!crafted) {
        throw new ActionError(
          `Не смог сделать инструмент для ${ruLabel(blockName)}` + (lastError ? `: ${errorMessage(lastError)}` : ''),
          { block: blockName },
        );
      }
    }
  }

  /**
   * Закрывает окно, оставшееся от предыдущего шага. mineflayer держит окно открытым,
   * пока его не закроют: после сбоя (например, печь не поставилась) чужие клики уходят
   * не в то окно и крафт падает с «updateSlot … did not fire within timeout».
   */
  async _closeStaleWindow() {
    const win = this.bot.currentWindow;
    if (!win) return;
    try {
      this.logger.debug('Закрываю оставшееся окно %s', win.type);
      await this.bot.closeWindow(win);
    } catch (error) {
      this.logger.debug('Не смог закрыть окно: %s', errorMessage(error));
    }
  }

  async _craftStep(step, token) {
    const itemData = this.mcData.itemsByName[step.item];
    if (!itemData) throw new ActionError(`Неизвестный предмет ${step.item}`);
    await this._closeStaleWindow();
    let table = null;
    if (step.requiresTable) table = await this._findOrPlaceTable(token);

    let recipes = [];
    try {
      recipes = this.bot.recipesAll(itemData.id, null, true) || [];
    } catch (error) {
      throw new ActionError(`Ошибка поиска рецепта ${ruLabel(step.item)}: ${errorMessage(error)}`);
    }
    let candidates = recipes.filter((r) => !!r.requiresTable === !!step.requiresTable);
    if (candidates.length === 0) candidates = recipes;
    if (candidates.length === 0) throw new ActionError(`Нет рецепта для ${ruLabel(step.item)}`);

    const plannedIds = new Set((step.ingredients || []).map((i) => i.id));
    let recipe = candidates.find((r) => {
      const minus = (r.delta || []).filter((d) => d.count < 0).map((d) => d.id);
      return minus.length === plannedIds.size && minus.every((id) => plannedIds.has(id));
    });
    if (!recipe) {
      // Планировщик мог выбрать другую породу дерева / аналог ингредиента:
      // берём первый рецепт, ингредиенты которого реально есть в рюкзаке.
      let affordable = [];
      try {
        affordable = this.bot.recipesFor(itemData.id, null, Math.max(1, step.count), table || undefined) || [];
      } catch (error) {
        this.logger.debug('recipesFor(%s): %s', step.item, errorMessage(error));
      }
      const sameTable = affordable.filter((r) => !!r.requiresTable === !!step.requiresTable);
      recipe = sameTable[0] || affordable[0] || candidates[0];
    }

    const have = this._countItem(step.item);
    const perCraft = recipe.result?.count || step.resultCount || 1;
    const times = Math.max(1, Math.ceil((step.count - have) / perCraft));

    // Проверяем, что ингредиентов действительно хватает (после добычи их может быть
    // меньше, чем планировали) и при нехватке — добираем их, а не падаем с «missing ingredient».
    const missingIngredients = () => {
      const missing = [];
      for (const d of recipe.delta || []) {
        if (d.count >= 0) continue;
        const need = -d.count * times;
        let haveCount = 0;
        try {
          haveCount = this.bot.inventory.count(d.id, null);
        } catch (_) {
          haveCount = 0;
        }
        if (haveCount < need) {
          const name = this.mcData.items[d.id]?.name;
          if (!name) continue;
          const existing = missing.find((m) => m.name === name);
          if (existing) existing.count += need - haveCount;
          else missing.push({ name, count: need - haveCount });
        }
      }
      return missing;
    };
    let missing = missingIngredients();
    if (missing.length > 0) {
      this.logger.info(
        'Для %s не хватает: %s — добываю',
        ruLabel(step.item),
        missing.map((m) => `${ruLabel(m.name)} ×${m.count}`).join(', '),
      );
      for (const need of missing) {
        if (token) token.throwIfCancelled();
        await this._obtainItem(need.name, this._countItem(need.name) + need.count, true, token);
      }
      missing = missingIngredients();
      if (missing.length > 0) {
        throw new ActionError(
          `Не хватает ингредиентов для ${ruLabel(step.item)}: ${missing
            .map((m) => `${ruLabel(m.name)} ×${m.count}`)
            .join(', ')}`,
        );
      }
    }
    const before = have;
    try {
      await withTimeout(this.bot.craft(recipe, times, table || undefined), 45000, 'крафт');
    } catch (error) {
      throw new ActionError(`Крафт ${ruLabel(step.item)} не удался: ${errorMessage(error)}`);
    }
    await sleep(200);
    if (this._countItem(step.item) <= before && !table) {
      // бывает, что результат просто не успел обновиться — проверим ещё раз
      await sleep(400);
    }
    if (this._countItem(step.item) <= before) {
      throw new ActionError(`Крафт ${ruLabel(step.item)} не дал результата (проверь ингредиенты)`);
    }
  }

  async _hasTableNearby(radius = 24) {
    if (!this.connected) return false;
    const id = this.mcData.blocksByName.crafting_table?.id;
    if (id == null) return false;
    try {
      return !!this.bot.findBlock({ matching: id, maxDistance: radius });
    } catch (_) {
      return false;
    }
  }

  async _findOrPlaceTable(token) {
    let table = this.world.findBlockInstance('crafting_table');
    if (table) {
      const dist = table.position.distanceTo(this.bot.entity.position);
      if (dist <= 3) return table;
      try {
        await this._gotoBlock(table, 2, token);
        return table;
      } catch (error) {
        if (error instanceof CancelledError) throw error;
        this.logger.debug('Не дошёл до верстака: %s', error.message);
      }
    }
    if (this._countItem('crafting_table') < 1) {
      await this._obtainItem('crafting_table', 1, true, token);
    }
    const placed = await this._placeItemAdjacent('crafting_table', token);
    if (placed) return placed;
    throw new ActionError('Не смог поставить верстак — вокруг нет свободного места');
  }

  /** Найти печь рядом или поставить свою (при нужде — скрафтить из булыжника). */
  async _findOrPlaceFurnace(token) {
    const found = this.world.findBlockInstance('furnace');
    if (found) {
      const dist = found.position.distanceTo(this.bot.entity.position);
      if (dist <= 3) return found;
      try {
        await this._gotoBlock(found, 2, token);
        return found;
      } catch (error) {
        if (error instanceof CancelledError) throw error;
        this.logger.debug('Не дошёл до печи: %s', errorMessage(error));
      }
    }
    if (this._countItem('furnace') < 1) await this._obtainItem('furnace', 1, true, token);
    const placed = await this._placeItemAdjacent('furnace', token);
    if (placed) return placed;
    throw new ActionError('Не смог поставить печь — вокруг нет свободного места');
  }

  /** Топливо под нужное число плавок: {type, name, count}. */
  _pickFuel(units) {
    const items = this.bot.inventory.items();
    for (const fuel of FUELS) {
      const stack = items.find(
        (i) => i.name === fuel.name || (fuel.family && this.planner.familyOf(i.name) === fuel.family),
      );
      if (!stack) continue;
      const need = Math.max(1, Math.ceil(units / fuel.capacity));
      if (stack.count < need) continue;
      return { type: stack.type, name: stack.name, count: need };
    }
    return null;
  }

  /** Шаг плана «плавить»: сырьё + топливо в печь, ждём, забираем. */
  async _smeltStep(step, token) {
    const itemName = step.item;
    const inputName = step.input || (this.planner.smeltRecipe(itemName) || {}).input;
    if (!inputName) throw new ActionError(`Не знаю, что плавить ради ${ruLabel(itemName)}`);
    const need = Math.max(1, Number(step.count) || 1);
    const before = this._countItem(itemName);
    await this._closeStaleWindow();
    let furnaceBlock = await this._findOrPlaceFurnace(token);
    let attempts = 0;
    while (this._countItem(itemName) - before < need && attempts < need * 2 + 3) {
      attempts += 1;
      if (token) token.throwIfCancelled();
      const inputItem = this.bot.inventory.items().find((i) => i.name === inputName);
      if (!inputItem) break;
      const left = need - (this._countItem(itemName) - before);
      const batch = Math.min(left, inputItem.count, 8);
      const fuel = this._pickFuel(batch);
      if (!fuel) throw new ActionError('Нет топлива для печи (нужен уголь, древесный уголь, доски или брёвна)');
      try {
        this.logger.info('Плавка: %s ×%d + %s ×%d', ruLabel(inputName), batch, ruLabel(fuel.name), fuel.count);
        await this._smeltBatch(furnaceBlock, inputItem, batch, fuel, token);
      } catch (error) {
        if (error instanceof CancelledError) throw error;
        this.logger.warn('Печь не сработала (%s) — ищу/ставлю новую', errorMessage(error));
        furnaceBlock = await this._findOrPlaceFurnace(token);
        continue;
      }
    }
    const got = this._countItem(itemName) - before;
    if (got <= 0) {
      throw new ActionError(
        `Не смог выплавить ${ruLabel(itemName)}: в печи ничего не вышло`,
        { hint: 'нужна печь, топливо и руда' },
      );
    }
    return got;
  }

  async _smeltBatch(block, inputItem, count, fuel, token) {
    const furnace = await withTimeout(this.bot.openFurnace(block), 10000, 'открыть печь');
    try {
      await withTimeout(furnace.putFuel(fuel.type, null, fuel.count), 8000, 'загрузить топливо');
      await withTimeout(furnace.putInput(inputItem.type, null, count), 8000, 'загрузить сырьё');
      const deadline = Date.now() + Math.max(20000, count * 12000);
      while (Date.now() < deadline) {
        if (token) token.throwIfCancelled();
        await sleep(600);
        const out = furnace.outputItem();
        if (out && out.type !== -1 && out.count >= count) break;
        const fuelSlot = furnace.fuelItem();
        if (!fuelSlot || fuelSlot.type === -1 || fuelSlot.count === 0) {
          const more = this._pickFuel(count);
          if (more) await furnace.putFuel(more.type, null, more.count).catch(() => {});
        }
      }
      const out = furnace.outputItem();
      if (out && out.type !== -1 && out.count > 0) {
        await withTimeout(furnace.takeOutput(), 8000, 'забрать из печи');
      }
      const leftover = furnace.inputItem();
      if (leftover && leftover.type !== -1 && leftover.count > 0) {
        await furnace.takeInput().catch(() => {});
      }
    } finally {
      try {
        furnace.close();
      } catch (_) {
        /* окно могло закрыться само */
      }
    }
  }

  /**
   * Места под печь/верстак может не быть вовсе — например, бот стоит в шахте 1×1,
   * где все соседние клетки заняты. Выкапываем нишу в стене на уровне ног: воздух
   * появляется, и предмет встаёт в неё. Возвращает true, если блок удалён.
   */
  async _digNiche(token) {
    const bot = this.bot;
    const base = bot.entity.position.floored();
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      if (token) token.throwIfCancelled();
      const wall = bot.blockAt(base.offset(dx, 0, dz));
      if (!wall || wall.type === 0 || !wall.diggable) continue;
      if (wall.name === 'bedrock' || /water|lava/.test(wall.name)) continue;
      try {
        this.logger.debug('Нет места под блок — копаю нишу в %s', wall.name);
        await withTimeout(bot.dig(wall), 15000, 'копание ниши');
        await sleep(250);
        return true;
      } catch (error) {
        this.logger.debug('Ниша не вышла: %s', errorMessage(error));
      }
    }
    return false;
  }

  async _placeItemAdjacent(itemName, token) {
    const bot = this.bot;
    const offsets = [
      [1, 0, 0],
      [-1, 0, 0],
      [0, 0, 1],
      [0, 0, -1],
      [1, 0, 1],
      [-1, 0, 1],
      [1, 0, -1],
      [-1, 0, -1],
      [0, 1, 1],
      [0, 1, -1],
      [1, 1, 0],
      [-1, 1, 0],
    ];
    const neighbors = [
      [0, -1, 0],
      [0, 0, 1],
      [0, 0, -1],
      [1, 0, 0],
      [-1, 0, 0],
      [0, 1, 0],
    ];
    try {
      await this._equip(itemName);
    } catch (_) {
      return null;
    }

    const attempt = async () => {
      const base = bot.entity.position.floored();
      for (const [dx, dy, dz] of offsets) {
        if (token) token.throwIfCancelled();
        const target = base.offset(dx, dy, dz);
        const targetBlock = bot.blockAt(target);
        if (!targetBlock || !/^(air|cave_air|void_air)$/.test(targetBlock.name)) continue;
        for (const [nx, ny, nz] of neighbors) {
          const refPos = target.offset(nx, ny, nz);
          const ref = bot.blockAt(refPos);
          if (!ref || ref.boundingBox !== 'block') continue;
          if (/water|lava/.test(ref.name)) continue;
          const face = target.minus(refPos);
          try {
            await bot.lookAt(refPos.offset(0.5, 0.5, 0.5), true);
            await withTimeout(bot.placeBlock(ref, face), 6000, 'установка блока');
            await sleep(300);
            const check = bot.blockAt(target);
            if (check && check.name === itemName) return check;
          } catch (error) {
            this.logger.debug('Не поставил %s: %s', itemName, error.message);
          }
        }
      }
      return null;
    };

    const placed = await attempt();
    if (placed) return placed;
    // Второй заход — уже с выкопанной нишей (в шахте иначе ставить просто некуда).
    if (await this._digNiche(token)) {
      await sleep(150);
      const again = await attempt();
      if (again) return again;
    }
    return null;
  }

  // -------------------------------------------------------------- строительство

  /**
   * Разбирает координаты из того, как их пишет игрок: "100 64 -5", "100,64,-5",
   * [{x:..,y:..,z:..}] (уже числа) — возвращает {x,y,z} или null.
   */
  static parseCoords(input) {
    if (input == null) return null;
    if (typeof input === 'object') {
      const x = Number(input.x);
      const y = Number(input.y);
      const z = Number(input.z);
      return [x, y, z].every(Number.isFinite) ? { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) } : null;
    }
    const parts = String(input)
      .replace(/[()\[\]{}]/g, ' ')
      .replace(/;/g, ' ')
      .split(/[\s,]+/)
      .filter(Boolean);
    if (parts.length < 3) return null;
    const [x, y, z] = parts.slice(0, 3).map(Number);
    return [x, y, z].every(Number.isFinite) ? { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) } : null;
  }

  /**
   * «Поставь 3 блока на X Y Z» — одна точка, но блоков несколько.
   * Разворачиваем в линию: ищем свободное направление (+X, −X, +Z, −Z, вверх).
   * isFree(pos) — можно ли ставить в клетку.
   */
  static expandLine(start, count, isFree) {
    const total = Math.max(1, Math.min(Number(count) || 1, 256));
    if (total === 1) return [start];
    const dirs = [
      [1, 0, 0],
      [-1, 0, 0],
      [0, 0, 1],
      [0, 0, -1],
      [0, 1, 0],
    ];
    for (const [dx, dy, dz] of dirs) {
      const cells = [];
      for (let i = 0; i < total; i += 1) cells.push({ x: start.x + dx * i, y: start.y + dy * i, z: start.z + dz * i });
      if (cells.every((pos) => isFree(pos))) return cells;
    }
    return [start];
  }

  /**
   * Разбирает, что стоит в нужных клетках.
   * getBlock(pos) возвращает блок или null — null означает «участок мира не загружен»,
   * и это НЕ то же самое, что «там уже стоит нужный блок». Путаница этих двух
   * случаев приводила к ответу «всё уже стоит» на координаты в незагруженном чанке.
   */
  static classifyPlaceTargets(wanted, blockName, getBlock) {
    const air = /^(air|cave_air|void_air)$/;
    // Трава и цветы не мешают поставить блок — Minecraft их заменяет сам.
    const already = [];
    const occupied = [];
    const pending = [];
    const unloaded = [];
    for (const pos of wanted) {
      const at = getBlock ? getBlock(pos) : null;
      if (!at) {
        unloaded.push(pos);
      } else if (Actions.isPlacedBlock(at, blockName)) {
        already.push(pos);
      } else if (!air.test(at.name) && !isReplaceable(at.name)) {
        occupied.push({ ...pos, was: at.name });
      } else {
        pending.push(pos);
      }
    }
    return { already, occupied, pending, unloaded };
  }

  /** Настенный факел — тот же материал, но другое состояние блока в мире. */
  static isPlacedBlock(at, blockName) {
    return !!at && (at.name === blockName ||
      (blockName === 'torch' && at.name === 'wall_torch') ||
      (blockName === 'soul_torch' && at.name === 'soul_wall_torch') ||
      (blockName === 'redstone_torch' && at.name === 'redstone_wall_torch'));
  }

  /**
   * Не даём pathfinder прорубать уже построенные стены ради короткого пути
   * или занимать клетки чертежа временными лесами. Прямую установку блоков
   * эти ограничения не запрещают. Вложенные защиты снимаются независимо.
   */
  _protectBuildCells(points) {
    const movements = this.bot && this.bot.pathfinder && this.bot.pathfinder.movements;
    if (!movements) return () => {};
    const keys = new Set(points.map((p) => `${p.x},${p.y},${p.z}`));
    const avoid = (block) => {
      const p = block && (block.position || block);
      return p && keys.has(`${p.x},${p.y},${p.z}`) ? 100 : 0;
    };
    const lists = [movements.exclusionAreasBreak, movements.exclusionAreasPlace].filter(Array.isArray);
    for (const list of lists) list.push(avoid);
    return () => {
      for (const list of lists) {
        const index = list.indexOf(avoid);
        if (index !== -1) list.splice(index, 1);
      }
    };
  }

  /**
   * Порядок установки: каждый блок ставится на уже стоящую опору.
   *
   * Крыша «в лоб» не встаёт: центральная клетка висит в воздухе, и бот
   * честно отвечает «не к чему прикрепить». Живой игрок кладёт крышу от
   * краёв к середине — здесь то же самое: сначала клетки, у которых есть
   * твёрдый сосед, потом соседи тех, что уже поставлены.
   */
  static orderBySupport(pending, isSolid, dist = () => 0) {
    const key = (p) => `${p.x},${p.y},${p.z}`;
    const done = new Set();
    const left = pending.slice().sort((a, b) => a.y - b.y || dist(a) - dist(b));
    const ordered = [];
    const neighbours = [
      { dx: 0, dy: -1, dz: 0 },
      { dx: 0, dy: 1, dz: 0 },
      { dx: 1, dy: 0, dz: 0 },
      { dx: -1, dy: 0, dz: 0 },
      { dx: 0, dy: 0, dz: 1 },
      { dx: 0, dy: 0, dz: -1 },
    ];
    const supported = (p) =>
      neighbours.some((n) => {
        const side = { x: p.x + n.dx, y: p.y + n.dy, z: p.z + n.dz };
        if (done.has(key(side))) return true;
        try {
          return isSolid(side);
        } catch (_) {
          return false;
        }
      });
    while (left.length > 0) {
      let index = left.findIndex(supported);
      if (index === -1) index = 0; // всё висит в воздухе — ставим как есть
      const [block] = left.splice(index, 1);
      ordered.push(block);
      done.add(key(block));
    }
    return ordered;
  }

  async _makeWorkStair(target, bounds, token, recorded = [], { access = false } = {}) {
    const { Vec3 } = require('vec3');
    const baseY = Math.floor(bounds.floorY);
    const h = Math.max(1, Math.min(4, Math.ceil(target.y - baseY - 0.62)));
    const candidates = [
      { x: bounds.minX - 1, z: Math.max(bounds.minZ, Math.min(target.z, bounds.maxZ)), dx: -1, dz: 0 },
      { x: bounds.maxX + 1, z: Math.max(bounds.minZ, Math.min(target.z, bounds.maxZ)), dx: 1, dz: 0 },
      { z: bounds.minZ - 1, x: Math.max(bounds.minX, Math.min(target.x, bounds.maxX)), dx: 0, dz: -1 },
      { z: bounds.maxZ + 1, x: Math.max(bounds.minX, Math.min(target.x, bounds.maxX)), dx: 0, dz: 1 },
    ].sort((a, b) => this.bot.entity.position.distanceTo(new Vec3(a.x + 0.5, baseY, a.z + 0.5)) -
      this.bot.entity.position.distanceTo(new Vec3(b.x + 0.5, baseY, b.z + 0.5)));
    for (const c of candidates) {
      const top = new Vec3(c.x + 0.5, baseY + h, c.z + 0.5);
      if (!access && spatial.placeFaces(this.bot, target, top).length === 0) continue;
      const positions = [];
      let safe = true;
      for (let column = 0; column < h; column += 1) {
        const height = column + 1;
        const bottom = new Vec3(c.x + c.dx * (h - 1 - column), baseY, c.z + c.dz * (h - 1 - column));
        if (!spatial.canStand(this.bot, bottom.offset(0.5, 0, 0.5))) { safe = false; break; }
        for (let y = 0; y < height + 2; y += 1) {
          const at = this.bot.blockAt(bottom.offset(0, y, 0));
          if (!at || !isReplaceable(at.name) || this._mineProtected(at)) { safe = false; break; }
          if (y < height) positions.push(bottom.offset(0, y, 0));
        }
        if (!safe) break;
      }
      if (!safe) continue;
      const material = ['dirt', 'cobblestone', 'oak_planks', 'birch_planks', 'spruce_planks']
        .find((name) => this._countItem(name) >= positions.length);
      if (!material) return [];
      const placed = [];
      this.logger.info('Стройка: рабочая лестница на %d ступени, %d временных блоков', h, positions.length);
      for (const p of positions) {
        if (token) token.throwIfCancelled();
        if (!(await this._approachBlock(p, token, { mode: 'place' }))) return placed;
        const option = spatial.placeFaces(this.bot, p)[0];
        if (!option) return placed;
        await this._equip(material);
        try {
          await withTimeout(this.bot.placeBlock(option.ref, option.face), 6000, 'рабочая ступень');
          const at = this.bot.blockAt(p);
          if (!at || at.name !== material) return placed;
          const step = { position: p, name: material };
          placed.push(step);
          recorded.push(step);
        } catch (error) {
          if (error instanceof CancelledError) throw error;
          return placed;
        }
      }
      return placed;
    }
    return [];
  }

  async _removeWorkStairs(steps, token) {
    if (!steps.length || (token && token.cancelled)) return { removed: 0, remaining: steps.length };
    const { Vec3 } = require('vec3');
    const remaining = () => steps.filter((s) => {
      const at = this.bot.blockAt(s.position);
      return !at || at.name === s.name;
    });
    const y = Math.min(...steps.map((s) => s.position.y));
    const avoid = new Set(steps.map((s) => spatial.key(s.position)));
    // Два прохода: после разборки нижних/соседних ступеней может открыться
    // грань временного блока, который был закрыт в первом проходе.
    for (let pass = 0; pass < 2 && remaining().length; pass += 1) {
      const around = [];
      for (const step of steps) for (const d of spatial.SIDES.slice(1, 5)) {
        const p = new Vec3(step.position.x + d.x + 0.5, y, step.position.z + d.z + 0.5);
        if (spatial.canStand(this.bot, p, avoid)) around.push(p);
      }
      if (!around.length) break;
      const walk = await this._travelTo(spatial.workGoal(around), 10000, token, 'убрать рабочую лестницу');
      if (!walk.ok) break;
      for (const step of remaining().sort((a, b) => b.position.y - a.position.y)) {
        if (token) token.throwIfCancelled();
        const at = this.bot.blockAt(step.position);
        if (!at || at.name !== step.name) continue;
        // Это наши временные ступени, и геометрия уже изменилась: общий
        // cooldown добычи не должен запрещать ограниченную повторную уборку.
        this._failedBlocks.delete(`dig:${spatial.key(step.position)}`);
        await this._digFar(at, token);
      }
    }
    await sleep(300);
    await this._sweepDrops(steps.map((s) => s.position), token);
    const left = remaining().length;
    if (left) this.logger.debug('Временных ступеней осталось %d: не удалось безопасно разобрать', left);
    return { removed: steps.length - left, remaining: left };
  }

  /** Все клетки прямоугольного параллелепипеда между двумя углами (снизу вверх). */
  static boxPositions(from, to, limit = 128) {
    const a = Actions.parseCoords(from);
    const b = Actions.parseCoords(to);
    if (!a || !b) return { positions: [], error: 'Не понял координаты' };
    const xs = [Math.min(a.x, b.x), Math.max(a.x, b.x)];
    const ys = [Math.min(a.y, b.y), Math.max(a.y, b.y)];
    const zs = [Math.min(a.z, b.z), Math.max(a.z, b.z)];
    const total = (xs[1] - xs[0] + 1) * (ys[1] - ys[0] + 1) * (zs[1] - zs[0] + 1);
    if (total > limit) {
      return { positions: [], error: `Слишком большой объём: ${total} блоков, а можно не больше ${limit}` };
    }
    const positions = [];
    for (let y = ys[0]; y <= ys[1]; y += 1) {
      for (let x = xs[0]; x <= xs[1]; x += 1) {
        for (let z = zs[0]; z <= zs[1]; z += 1) positions.push({ x, y, z });
      }
    }
    return { positions };
  }

  /**
   * Поставить блоки в заданные координаты: одна клетка или весь параллелепипед.
   * Бот сам добирает блоки в инвентарь, подходит на расстояние установки,
   * ставит на ближайшую твёрдую грань и проверяет, что блок действительно встал.
   */
  async placeBlocks({ block, positions, from, to, count }, token) {
    const blockName = this._resolveBlock(block);
    const limit = Math.max(1, Math.min(Number(this.config.actions.buildMaxBlocks) || 128, 512));

    let wanted = [];
    if (Array.isArray(positions) && positions.length > 0) {
      wanted = positions.map((p) => Actions.parseCoords(p)).filter(Boolean);
    } else if (from != null && to != null) {
      const box = Actions.boxPositions(from, to, limit);
      if (box.error) throw new ActionError(box.error, { hint: 'скажи меньший объём, например 3×3' });
      wanted = box.positions;
    } else if (positions && typeof positions === 'object') {
      const one = Actions.parseCoords(positions);
      if (one) wanted = [one];
    }
    // Одна точка + количество: «3 булыжника на X Y Z» — это линия из трёх.
    const howMany = Math.max(1, Math.min(Number(count) || 1, limit));
    if (wanted.length === 1 && howMany > 1) {
      const air = /^(air|cave_air|void_air)$/;
      const free = (pos) => {
        const at = this.bot.blockAt(new (require('vec3').Vec3)(pos.x, pos.y, pos.z));
        return !at || air.test(at.name) || at.name === blockName;
      };
      wanted = Actions.expandLine(wanted[0], howMany, free);
      this.logger.info('Стройка линией: %d блоков от (%d,%d,%d)', wanted.length, wanted[0].x, wanted[0].y, wanted[0].z);
    }
    // Одна координата — одна клетка, даже если модель повторила её в списке.
    wanted = [...new Map(wanted.map((p) => [`${p.x},${p.y},${p.z}`, p])).values()];
    if (wanted.length === 0) {
      throw new ActionError('Не понял, куда ставить блоки — нужны координаты', {
        hint: 'пример: поставь 3 камня на 100 64 -5 (или от 100 64 -5 до 102 64 -5)',
      });
    }
    if (wanted.length > limit) {
      throw new ActionError(`Слишком много блоков: ${wanted.length}, а можно не больше ${limit}`, {
        hint: 'разбей на несколько задач',
      });
    }

    return this._locked(token, async () => {
      const { Vec3 } = require('vec3');
      const key = (p) => `${p.x},${p.y},${p.z}`;
      const vec = (p) => new Vec3(p.x, p.y, p.z);
      const look = (p) => this.bot.blockAt(vec(p));
      const free = (at) => !!at && isReplaceable(at.name);
      const releaseProtection = this._protectBuildCells(wanted);
      const workSteps = [];
      let cleanedSteps = false;
      try {
        let targets = Actions.classifyPlaceTargets(wanted, blockName, look);
        if (targets.unloaded.length > 0) {
          this.logger.info('Участок стройки не загружен — подхожу ближе (%d клеток)', targets.unloaded.length);
          await this._loadChunksFor(targets.unloaded, token);
          targets = Actions.classifyPlaceTargets(wanted, blockName, look);
        }
        if (targets.pending.length === 0) {
          if (targets.unloaded.length > 0) {
            const first = targets.unloaded[0];
            throw new ActionError(
              `Не вижу, что в координатах (${first.x}, ${first.y}, ${first.z}) — участок мира не загрузился`,
              { hint: 'подойди ближе к месту стройки или скажи координаты рядом с ботом' },
            );
          }
          return {
            ok: true,
            block: blockName,
            placed: 0,
            already: targets.already.length,
            present: targets.already.length,
            expected: wanted.length,
            complete: targets.already.length === wanted.length,
            occupied: targets.occupied.length,
            skipped: targets.occupied.length,
            failed: [],
            note: targets.occupied.length > 0 ? 'Там уже стоят другие блоки — их не трогаю' : 'Всё уже стоит',
          };
        }

        const have = this._countItem(blockName);
        if (have < targets.pending.length) {
          this.logger.info('Для стройки нужно %d × %s, есть %d — добываю', targets.pending.length, blockName, have);
          this.notify(`Нужно ${targets.pending.length} ${ruLabel(blockName)} — добываю 🥔`);
          await this._obtainItem(blockName, targets.pending.length, true, token);
        }

        const reach = Math.max(2, Math.min(Number(this.config.actions.buildReach) || 4, 5));
        const botPos = () => this.bot.entity.position;
        const dist = (p) => botPos().distanceTo(vec(p));
        const solidAt = (p) => {
          const at = look(p);
          return !!at && at.boundingBox === 'block' && !/water|lava/.test(at.name);
        };

        // Изнутри можно замуровать себя. Выходим до установки стен, пока
        // проход ещё свободен; само движение не имеет права ломать чертёж.
        const pending = targets.pending;
        if (pending.length > 4) {
          const minX = Math.min(...pending.map((p) => p.x));
          const maxX = Math.max(...pending.map((p) => p.x));
          const minZ = Math.min(...pending.map((p) => p.z));
          const maxZ = Math.max(...pending.map((p) => p.z));
          const me = botPos();
          if (me.x >= minX && me.x < maxX + 1 && me.z >= minZ && me.z < maxZ + 1) {
            const y = Math.floor(me.y);
            const spots = [];
            for (let x = minX - 2; x <= maxX + 2; x += 1) for (let z = minZ - 2; z <= maxZ + 2; z += 1) {
              if (x >= minX && x <= maxX && z >= minZ && z <= maxZ) continue;
              const p = new Vec3(x + 0.5, y, z + 0.5);
              if (spatial.canStand(this.bot, p)) spots.push(p);
            }
            spots.sort((a, b) => dist(a) - dist(b));
            this.logger.info('Стройка: выхожу из середины дома, чтобы ставить стены снаружи');
            try {
              if (spots.length) await this._travelTo(spatial.workGoal(spots.slice(0, 24)),
                Math.min(this.config.actions.pathTimeoutMs, 12000), token, 'выход наружу');
            } catch (error) {
              if ((error && error.name === 'CancelledError') || (token && token.cancelled)) throw error;
              this.logger.debug('Не вышел наружу: %s', errorMessage(error));
            }
          }
        }

        let stairsTried = 0;
        const bounds = { minX: Math.min(...wanted.map((p) => p.x)), maxX: Math.max(...wanted.map((p) => p.x)),
          minZ: Math.min(...wanted.map((p) => p.z)), maxZ: Math.max(...wanted.map((p) => p.z)), floorY: Math.floor(botPos().y) };
        const accepted = new Set();
        const reasons = new Map();
        const placeCell = async (pos) => {
          if (token) token.throwIfCancelled();
          const target = vec(pos);
          let at = look(pos);
          if (!at) return 'участок мира не загрузился';
          if (Actions.isPlacedBlock(at, blockName)) return null;
          if (!free(at)) return `клетка занята: ${ruLabel(at.name)}`;

          const inTheWay = () => spatial.bodyOverlaps(this.bot, pos);
          if (inTheWay()) {
            await this._stepAside(target, token);
            if (inTheWay()) return 'я тут стою';
          }
          // Не запрещаем стоять во ВСЕХ будущих клетках. На крыше это
          // исключало единственный доступный верх уже построенной стены и
          // заставляло плодить лестницы. Текущая клетка/тело защищены отдельно.
          const avoid = new Set([spatial.key(pos)]);
          let approached = await this._approachBlock(target, token, { mode: 'place', reach, avoid });
          if (!approached && stairsTried < 2 && pos.y >= bounds.floorY + 2) {
            stairsTried += 1;
            const steps = await this._makeWorkStair(target, bounds, token, workSteps);
            this._failedBlocks.delete(`place:${spatial.key(pos)}`);
            if (steps.length) approached = await this._approachBlock(target, token, { mode: 'place', reach, avoid });
          }
          if (!approached) return 'нет безопасного подхода к видимой грани';
          if (inTheWay()) return 'я тут стою';
          // За время подхода сервер мог прислать запоздалое подтверждение.
          at = look(pos);
          if (Actions.isPlacedBlock(at, blockName)) return null;
          if (!free(at)) return at ? `клетка занята: ${ruLabel(at.name)}` : 'участок мира не загрузился';
          if (this._countItem(blockName) < 1) await this._obtainItem(blockName, 1, true, token);

          let tried = 0;
          let lastWhy = '';
          const options = spatial.placeFaces(this.bot, pos, botPos(), reach);
          for (const option of options.slice(0, 2)) {
            if (token) token.throwIfCancelled();
            const { ref, face } = option;
            tried += 1;
            let sneaking = false;
            try {
              if (!this.bot.heldItem || this.bot.heldItem.name !== blockName) await this._equip(blockName);
              if (option.sneak && this.bot.setControlState) { this.bot.setControlState('sneak', true); sneaking = true; }
              await withTimeout(this.bot.placeBlock(ref, face), 6000, 'установка по видимой грани');
              await sleep(100);
              if (Actions.isPlacedBlock(look(pos), blockName)) { accepted.add(key(pos)); return null; }
              lastWhy = `на ${ruLabel(ref.name)} не встал`;
            } catch (error) {
              if ((error && error.name === 'CancelledError') || (token && token.cancelled)) throw error;
              lastWhy = errorMessage(error);
              this.logger.debug('Блок в (%d,%d,%d) не встал: %s', pos.x, pos.y, pos.z, lastWhy);
              if (Actions.isPlacedBlock(look(pos), blockName)) { accepted.add(key(pos)); return null; }
            } finally {
              if (sneaking) this.bot.setControlState('sneak', false);
            }
          }
          return tried === 0 ? 'не к чему прикрепить' : `не встал (${truncate(lastWhy, 100)})`;
        };

        const runQueue = async (points) => {
          let queue = Actions.orderBySupport(points, solidAt, dist);
          let visited = 0;
          while (queue.length > 0) {
            if (token) token.throwIfCancelled();
            // Сначала удаляем клетку. Сортировать массив, который обходит
            // for..of, нельзя: это повторяло старые клетки и теряло новые.
            const pos = queue.shift();
            const reason = await placeCell(pos);
            if (reason) reasons.set(key(pos), reason);
            else reasons.delete(key(pos));
            visited += 1;
            if (visited % 6 === 0) queue = Actions.orderBySupport(queue, solidAt, dist);
          }
        };

        await runQueue(pending);
        // Ровно один повторный проход: опора могла появиться только после
        // соседней клетки. Проверяем сам мир, а не старый счётчик ошибок.
        const retry = Actions.classifyPlaceTargets(pending, blockName, look).pending;
        if (retry.length > 0) await runQueue(retry);
        await this._removeWorkStairs(workSteps, token);
        cleanedSteps = true;
        await sleep(150);
        if (token) token.throwIfCancelled();
        const final = Actions.classifyPlaceTargets(wanted, blockName, look);
        const placed = final.already.filter((p) => accepted.has(key(p))).length;
        const failed = [
          ...final.pending.map((p) => ({ ...p, reason: reasons.get(key(p)) || 'после проверки блок отсутствует' })),
          ...final.unloaded.map((p) => ({ ...p, reason: 'участок мира не загрузился' })),
        ];
        const summary = {
          ok: final.already.length > 0,
          block: blockName,
          placed,
          already: final.already.length - placed,
          present: final.already.length,
          expected: wanted.length,
          complete: final.already.length === wanted.length,
          skipped: final.occupied.length + failed.length,
          occupied: final.occupied.length,
          failedCount: failed.length,
          failed: failed.slice(0, 8),
        };
        this.logger.info('Стройка: поставил %d, на месте %d из %d (%s)', placed, final.already.length, wanted.length, blockName);
        if (!summary.ok) {
          const hint = failed.some((f) => /далеко/.test(f.reason))
            ? 'нужно ближе подойти или выбрать координаты рядом'
            : 'нужны свободные клетки и твёрдая опора рядом';
          throw new ActionError(`Не смог поставить ${ruLabel(blockName)} в эти координаты`, { hint });
        }
        return summary;
      } finally {
        try {
          if (!cleanedSteps && workSteps.length && !(token && token.cancelled)) await this._removeWorkStairs(workSteps, token);
          if (token && token.cancelled && workSteps.length) this.logger.debug('Остановлен немедленно: временные ступени оставлены на месте (%d)', workSteps.length);
        } finally { releaseProtection(); }
      }
    });
  }

  /**
   * Подходит к месту стройки и ждёт, пока сервер пришлёт участок мира.
   * blockAt() на незагруженном чанке возвращает null — без этого шага бот
   * «строил» в пустоте и отчитывался об успехе.
   */
  async _loadChunksFor(points, token) {
    if (!points || points.length === 0) return;
    const sum = points.reduce((acc, p) => ({ x: acc.x + p.x, y: acc.y + p.y, z: acc.z + p.z }), { x: 0, y: 0, z: 0 });
    const center = {
      x: Math.round(sum.x / points.length),
      y: Math.round(sum.y / points.length),
      z: Math.round(sum.z / points.length),
    };
    const reach = Math.max(2, Math.min(Number(this.config.actions.buildReach) || 4, 5));
    try {
      await this._travelTo(
        new goals.GoalNearXZ(center.x, center.z, 8),
        Math.min(Number(this.config.actions.pathTimeoutMs) || 20000, 20000),
        token,
        'путь к месту стройки',
      );
    } catch (error) {
      if (error instanceof CancelledError) throw error;
      this.logger.debug('Не дошёл до места стройки: %s', errorMessage(error));
    }
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      if (points.some((pos) => this.bot.blockAt(new (require('vec3').Vec3)(pos.x, pos.y, pos.z)))) return;
      if (token) token.throwIfCancelled();
      await sleep(200);
    }
  }

  /**
   * Строит объект по чертежу (см. building.shelterPlan): фаза за фазой,
   * материалы добывает сам. Возвращает, что и сколько поставил.
   */
  async buildStructure(plan, token) {
    if (!plan || !Array.isArray(plan.phases) || plan.phases.length === 0) {
      throw new ActionError('Нет чертежа — нечего строить');
    }
    const { Vec3 } = require('vec3');
    const limit = Math.max(1, Math.min(Number(this.config.actions.buildMaxBlocks) || 128, 512));
    const phases = plan.phases.map((phase) => ({ ...phase, block: this._resolveBlock(phase.block) }));
    const points = phases.flatMap((phase) => phase.positions || []);
    const releaseProtection = this._protectBuildCells([...points, ...(plan.doorCells || [])]);
    const look = (p) => this.bot.blockAt(new Vec3(p.x, p.y, p.z));
    const classify = (phase) => Actions.classifyPlaceTargets(phase.positions || [], phase.block, look);
    const accessSteps = [];
    let cleanedAccess = false;
    try {
      // Сначала выход с будущей крыши, потом сама крыша. Иначе бот мог
      // достроить 71/71, остаться наверху и не суметь подойти к нижней дыре.
      if (plan.origin && plan.inside && points.length && phases.some((phase) => classify(phase).pending.length > 0)) {
        const floorY = plan.origin.y + 1;
        const high = points.filter((p) => p.y >= floorY + 2).sort((a, b) => b.y - a.y)[0];
        if (high) {
          const bounds = { minX: Math.min(...points.map((p) => p.x)), maxX: Math.max(...points.map((p) => p.x)),
            minZ: Math.min(...points.map((p) => p.z)), maxZ: Math.max(...points.map((p) => p.z)), floorY };
          await this._locked(token, () => this._makeWorkStair(high, bounds, token, accessSteps, { access: true }));
        }
      }
      const placedByPhase = phases.map(() => 0);
      // Первый проход — слои по порядку. Второй чинит оставшиеся пропуски,
      // не трогая готовые клетки и не запрашивая материал на целый слой снова.
      for (let pass = 0; pass < 2; pass += 1) {
        for (const [phaseIndex, phase] of phases.entries()) {
          if (token) token.throwIfCancelled();
          let state = classify(phase);
          if (state.unloaded.length > 0) {
            await this._locked(token, () => this._loadChunksFor(state.unloaded, token));
            state = classify(phase);
          }
          const missing = state.pending;
          if (missing.length === 0) continue;
          if (phase.optional && this._countItem(phase.block) < missing.length) continue;
          for (let i = 0; i < missing.length; i += limit) {
            try {
              const result = await this.placeBlocks({ block: phase.block, positions: missing.slice(i, i + limit) }, token);
              placedByPhase[phaseIndex] += result.placed || 0;
            } catch (error) {
              if ((error && error.name === 'CancelledError') || (token && token.cancelled)) throw error;
              this.logger.info('Стройка: «%s» пока не закончена — %s', phase.name, errorMessage(error));
            }
          }
          const present = classify(phase).already.length;
          this.logger.info('Стройка: «%s» — на месте %d из %d', phase.name, present, phase.positions.length);
        }
      }
      if (accessSteps.length) await this._locked(token, () => this._removeWorkStairs(accessSteps, token));
      cleanedAccess = true;
      await sleep(200);
      if (token) token.throwIfCancelled();
      const done = phases.map((phase, index) => {
        const state = classify(phase);
        return {
          name: phase.name, block: phase.block, count: phase.positions.length,
          present: state.already.length,
          placed: placedByPhase[index],
          missing: phase.positions.length - state.already.length,
          optional: !!phase.optional,
        };
      });
      const required = done.filter((phase) => !phase.optional);
      const present = required.reduce((sum, phase) => sum + phase.present, 0);
      const expected = required.reduce((sum, phase) => sum + phase.count, 0);
      const placed = done.reduce((sum, phase) => sum + phase.placed, 0);
      if (present === 0) throw new ActionError('Ни один блок не встал — место не подходит');
      return {
        ok: true, complete: present === expected, structure: plan.id || 'build',
        placed, present, expected, missing: expected - present,
        phases: done, origin: plan.origin || null,
      };
    } finally {
      try {
        if (!cleanedAccess && accessSteps.length && !(token && token.cancelled)) {
          await this._locked(token, () => this._removeWorkStairs(accessSteps, token));
        }
      } finally { releaseProtection(); }
    }
  }

  // -------------------------------------------------------------- движение

  async goTo({ player, x, y, z, follow = false, distance }, token) {
    return this._locked(token, async () => {
      const cfg = this.config.actions;
      // distance: 0 — встать ровно в клетку (так заходят в дом), иначе радиус.
      const wanted = distance === 0 ? 0 : Math.max(1, Math.min(Number(distance) || cfg.followDistance, 8));
      const stopDistance = wanted;
      if (player) {
        const entity = this._findPlayerEntity(player);
        if (!entity) {
          const online = this._onlinePlayers().slice(0, 6);
          const list = online.length > 0 ? ` Сейчас в игре: ${online.join(', ')}.` : '';
          throw new ActionError(`Не вижу игрока «${player}».${list}`, {
            hint: 'игрок отошёл дальше зоны прорисовки или в другом мире — подойди ближе или назови ник точно',
          });
        }
        if (follow) {
          return this.followPlayer(entity.username || player, { distance: stopDistance });
        }
        await this._followEntity(entity, stopDistance, cfg.pathTimeoutMs, token);
        return { ok: true, arrivedAtPlayer: player, distance: Math.round(this.bot.entity.position.distanceTo(entity.position) * 10) / 10 };
      }
      const px = Number(x);
      const py = Number(y);
      const pz = Number(z);
      if (![px, py, pz].every(Number.isFinite)) {
        throw new ActionError('Нужны координаты x, y, z или имя игрока');
      }
      if (Math.abs(px) > 30000000 || Math.abs(pz) > 30000000 || py < -70 || py > 330) {
        throw new ActionError('Координаты вне допустимого мира');
      }
      const goal = stopDistance === 0
        ? new goals.GoalBlock(Math.floor(px), Math.floor(py), Math.floor(pz))
        : new goals.GoalNear(Math.floor(px), Math.floor(py), Math.floor(pz), stopDistance);
      try {
        const travel = await this._travelTo(goal, cfg.pathTimeoutMs, token, 'путь к точке');
        if (!travel.ok) throw new Error('не дошёл за отведённое время');
      } catch (error) {
        this._stopMovement();
        if (error instanceof CancelledError) throw error;
        throw new ActionError(`Не могу пройти к (${px}, ${py}, ${pz}): ${errorMessage(error)}`);
      }
      return { ok: true, position: this.world.position() };
    });
  }

  /**
   * Один владелец движения. Статическая цель, контроль прогресса и ограниченное
   * перестроение с изменением стоимости застрявшего участка; отмена без таймеров.
   */
  async _travelTo(goal, timeoutMs, token, label = 'путь', options = {}) {
    return this.navigation.travel(goal, timeoutMs, token, label, options);
  }

  async _gotoBlock(block, distance, token) {
    const goal = new goals.GoalNear(block.position.x, block.position.y, block.position.z, distance);
    const travel = await this._travelTo(goal, this.config.actions.pathTimeoutMs, token, 'путь к блоку');
    if (!travel.ok) {
      this._stopMovement();
      throw new ActionError(`Не могу подойти к блоку ${block.name}: не дошёл за отведённое время`);
    }
  }

  /** Ники всех игроков, которых сервер прислал в списке (не считая бота). */
  _onlinePlayers() {
    if (!this.connected) return [];
    const me = this.bot.username;
    return Object.keys(this.bot.players || {}).filter((name) => name && name !== me);
  }

  /** Игрок в сети и виден боту (у него есть сущность). */
  hasPlayer(name) {
    return !!this._findPlayerEntity(name);
  }

  /** Игрок в сети — даже если он далеко и сущность не загружена. */
  hasOnlinePlayer(name) {
    const wanted = String(name == null ? '' : name).trim().toLowerCase();
    if (!wanted) return false;
    return this._onlinePlayers().some((nick) => nick.toLowerCase() === wanted);
  }

  _findPlayerEntity(name) {
    if (!this.connected) return null;
    const players = this.bot.players || {};
    const exact = players[name];
    if (exact && exact.entity) return exact.entity;
    const lower = String(name).toLowerCase();
    for (const [username, player] of Object.entries(players)) {
      if (username.toLowerCase() === lower && player.entity) return player.entity;
    }
    return null;
  }

  async _followEntity(entity, distance, timeoutMs, token) {
    const travel = await this._travelTo(new goals.GoalFollow(entity, distance), timeoutMs, token, 'подход к игроку', { dynamic: true });
    if (!travel.ok) throw new ActionError('Не смог подойти к игроку: нет безопасного пути');
  }

  /**
   * Идти за игроком: не просто «дойти», а держаться рядом и повторять его путь —
   * в пещеру, в шахту, в портал, в другой мир.
   */
  followPlayer(playerName, options = {}) {
    const cfg = this.config.follow || {};
    const distance = Math.max(1, Math.min(Number(options.distance) || Number(cfg.distance) || 3, 8));
    this._startFollowing(playerName, distance, { portals: options.portals !== false && cfg.portals !== false });
    return { ok: true, following: String(playerName), distance, portals: this._followPortals };
  }

  /** Идём ли сейчас за кем-то (для статуса и автономности). */
  get followTarget() {
    return this.following;
  }

  _startFollowing(playerName, distance, options = {}) {
    this._followDistance = distance;
    this._followPortals = options.portals !== false;
    this._followLastSeen = null;
    this._followPortalAttemptAt = 0;
    this._followPortalBusy = false;
    this.following = playerName;
    if (this._followTimer) clearInterval(this._followTimer);
    this._followGoalKey = null;
    this._followTimer = setInterval(() => {
      if (!this.following || !this.connected) {
        this._stopFollowing();
        return;
      }
      // Пока бот занят задачей (копает, строит, готовит) — не дёргаем pathfinder:
      // иначе сопровождение срывает работу, а работа — сопровождение.
      if (this.mutex.locked) return;
      const entity = this._findPlayerEntity(this.following);
      if (!entity || !entity.position || !entity.isValid) {
        this._followLostTick();
        return;
      }
      this._followLastSeen = {
        at: Date.now(),
        position: entity.position.clone(),
        dimension: this.bot.game.dimension,
      };
      const p = entity.position;
      if (![p.x, p.y, p.z].every(Number.isFinite)) return;
      const dist = this.bot.entity.position.distanceTo(p);
      if (Number.isFinite(dist) && dist <= distance + 1) {
        if (this._followGoalKey !== null) {
          this.bot.pathfinder.setGoal(null);
          this._followGoalKey = null;
        }
        return;
      }
      // Если бот стоит на месте >4 с, а игрок далеко — маршрут не построился
      // (часто после спуска в шахту). Сбрасываем цель, чтобы pathfinder попробовал снова.
      const nowPos = this.bot.entity.position;
      const moved = !this._followPos || nowPos.distanceTo(this._followPos) > 0.35;
      if (moved) {
        this._followPos = nowPos.clone();
        this._followSince = Date.now();
      } else if (this._followGoalKey && Date.now() - (this._followSince || 0) > 4000) {
        this.bot.pathfinder.setGoal(null);
        this._followGoalKey = null;
        this._followSince = Date.now();
        this.logger.debug('Сопровождение: маршрут застрял — пересчитываю');
      }
      const key = `${Math.floor(p.x)}:${Math.floor(p.y)}:${Math.floor(p.z)}`;
      if (key === this._followGoalKey) return; // цель та же — не мешаем идти
      this._followGoalKey = key;
      this.bot.pathfinder.setGoal(new goals.GoalNear(
        Math.floor(p.x),
        Math.floor(p.y),
        Math.floor(p.z),
        distance,
      ), true); // динамическая цель: пересчитывается, если маршрут сбросился
    }, 1000);
    if (this._followTimer.unref) this._followTimer.unref();
    this.logger.info('Иду за %s', playerName);
  }

  _stopFollowing() {
    this.following = null;
    this._followPortalBusy = false;
    this._followLastSeen = null;
    if (this._followTimer) {
      clearInterval(this._followTimer);
      this._followTimer = null;
    }
  }

  /**
   * Игрока не видно. Причины две: он далеко (увидим, когда подойдём) или ушёл
   * в другой мир через портал. Вторую разбираем отдельно: идём к порталу и
   * заходим в него сами — «туда, куда зашёл игрок».
   */
  _followLostTick() {
    const last = this._followLastSeen;
    if (!last) return;
    if (!this._followPortals) return;
    if (this._followPortalBusy) return;
    if (Date.now() - last.at < 3000) return;
    if (Date.now() - this._followPortalAttemptAt < 20000) return;
    const names = this.bot.game.dimension === 'minecraft:the_end'
      ? ['end_portal', 'end_gateway']
      : ['nether_portal'];
    const found = this.world.findBlocks(names, { radius: 48, count: 4 });
    if (found.length === 0) return;
    const portal = found[0];
    const from = last.position;
    if (from && portal.position.distanceTo(from) > 64) return;
    this._followPortalAttemptAt = Date.now();
    this._followPortalBusy = true;
    this._followThroughPortal(portal, from)
      .catch((error) => {
        if (!(error instanceof CancelledError)) this.logger.warn('Портал: %s', errorMessage(error));
      })
      .finally(() => {
        this._followPortalBusy = false;
      });
  }

  /** Подойти к порталу и войти в него, чтобы оказаться в том же мире, что игрок. */
  async _followThroughPortal(portal, from) {
    if (!this.connected) return false;
    const target = String(this.following || 'игрок');
    const before = this.bot.game.dimension;
    this.logger.info(
      'Игрок %s пропал — иду к порталу (%d, %d, %d)%s',
      target,
      portal.position.x,
      portal.position.y,
      portal.position.z,
      from ? ` от (${Math.round(from.x)}, ${Math.round(from.y)}, ${Math.round(from.z)})` : '',
    );
    this.notify('Ты куда-то ушёл — иду за тобой в портал 🥔');
    try {
      await this._travelTo(
        new goals.GoalNear(portal.position.x, portal.position.y, portal.position.z, 1),
        25000,
        null,
        'путь к порталу',
      );
    } catch (error) {
      if (error instanceof CancelledError) throw error;
      this.logger.debug('До портала не дошёл: %s', errorMessage(error));
    }
    // Входим: смотрим в портал и идём вперёд, пока не сменится измерение.
    const deadline = Date.now() + 15000;
    let entered = false;
    while (Date.now() < deadline) {
      if (!this.connected) break;
      if (this.bot.game.dimension !== before) {
        entered = true;
        break;
      }
      const center = portal.position.offset(0.5, 0.5, 0.5);
      const distance = this.bot.entity.position.distanceTo(center);
      if (distance > 2.2) {
        try {
          this.bot.pathfinder.setGoal(
            new goals.GoalNear(portal.position.x, portal.position.y, portal.position.z, 1),
            true,
          );
        } catch (_) {
          /* попробуем на следующем шаге */
        }
      } else {
        try {
          this.bot.pathfinder.setGoal(null);
          await this.bot.lookAt(center, true);
          this.bot.setControlState('forward', true);
          // В рамке портала иногда нужно прыгнуть, чтобы не застрять.
          if (this.bot.entity.position.y + 1 < portal.position.y) this.bot.setControlState('jump', true);
        } catch (_) {
          /* управление может быть недоступно в момент телепорта */
        }
      }
      await sleep(250);
    }
    try {
      this.bot.clearControlStates();
      this.bot.setControlState('jump', false);
      this.bot.pathfinder.setGoal(null);
    } catch (_) {
      /* бот мог уже перенестись */
    }
    if (entered) {
      this.logger.info('Перешёл за игроком: %s → %s', before, this.bot.game.dimension);
      this.notify('Я тоже перешёл 🥔 Иду за тобой');
      this._followLastSeen = null;
      return true;
    }
    this.logger.info('В портал войти не получилось (остался в %s)', before);
    this.notify('Портал меня не пустил — жду тебя здесь 🥔');
    return false;
  }

  async _exploreInternal(distance, token) {
    if (!this.connected) return false;
    const base = this.bot.entity.position.clone();
    const attempts = 4;
    for (let i = 0; i < attempts; i += 1) {
      if (token) token.throwIfCancelled();
      const angle = Math.random() * Math.PI * 2;
      const r = distance * (0.6 + Math.random() * 0.6);
      const target = base.offset(Math.cos(angle) * r, 0, Math.sin(angle) * r);
      const goal = new goals.GoalNearXZ(Math.floor(target.x), Math.floor(target.z), 3);
      try {
        const travel = await this._travelTo(goal, 25000, token, 'разведка местности');
        if (travel.ok) return true;
      } catch (error) {
        if (error instanceof CancelledError) throw error;
        this._stopMovement();
      }
    }
    return false;
  }

  async explore({ distance } = {}, token) {
    return this._locked(token, async () => {
      const dist = Math.max(8, Math.min(Number(distance) || this.config.actions.exploreRadius, 200));
      const start = this.bot.entity.position.clone();
      const moved = await this._exploreInternal(dist, token);
      const travelled = Math.round(start.distanceTo(this.bot.entity.position));
      const scan = {};
      for (const name of ['oak_log', 'birch_log', 'coal_ore', 'iron_ore', 'sand', 'water']) {
        const found = this.world.findBlocks([name], { radius: 24, count: 4 });
        if (found.length > 0) scan[name] = found.length;
      }
      return {
        ok: moved,
        travelled,
        position: this.world.position(),
        discovered: scan,
        note: moved ? undefined : 'Не смог уйти далеко — вокруг препятствия',
      };
    });
  }

  // -------------------------------------------------------------- инвентарь

  async equipItem({ item }, token) {
    const itemName = this._resolveItem(item);
    return this._locked(token, async () => {
      await this._equip(itemName);
      return { ok: true, equipped: itemName, note: 'Инструмент в руке' };
    });
  }

  async _equip(itemName) {
    const invItem = this.bot.inventory.items().find((i) => i.name === itemName);
    if (!invItem) throw new ActionError(`В инвентаре нет: ${ruLabel(itemName)}`);
    if (this.bot.heldItem && this.bot.heldItem.name === itemName) return; // уже в руке
    try {
      await withTimeout(this.bot.equip(invItem, 'hand'), 8000, 'экипировка');
    } catch (error) {
      throw new ActionError(`Не смог взять ${ruLabel(itemName)}: ${errorMessage(error)}`);
    }
  }

  async giveItem({ item, count = 1, player }, token) {
    const itemName = this._resolveItem(item);
    const owner = this.memory.getOwner();
    const targetName = player || (owner && owner.name);
    if (!targetName) throw new ActionError('Не знаю, кому передавать — никто не назначен владельцем');
    const amount = Math.max(1, Math.min(Number(count) || 1, 256));
    return this._locked(token, async () => {
      let entity = this._findPlayerEntity(targetName);
      if (!entity) throw new ActionError(`Игрок ${targetName} не в сети или далеко`);
      await this._obtainItem(itemName, amount, true, token);

      const countOf = () =>
        this.bot.inventory.items().filter((i) => i.name === itemName).reduce((sum, i) => sum + i.count, 0);

      let delivered = 0;
      let sawPickup = false;
      // Попыток больше, чем «на глаз»: бросок зависит от серверного поворота,
      // и первые попытки нужны только для калибровки (_throwCalib).
      for (let attempt = 1; attempt <= 6 && !sawPickup; attempt += 1) {
        if (token) token.throwIfCancelled();
        entity = this._findPlayerEntity(targetName) || entity;
        if (!entity || !entity.isValid) throw new ActionError(`Игрок ${targetName} пропал`);

        const invItem = this.bot.inventory.items().find((i) => i.name === itemName && i.count > 0);
        if (!invItem) break;

        // 1. Встаём в точку, из которой бросок попадёт в игрока.
        // Первые попытки — по калибровке, дальше бросаем почти вплотную.
        await this._standForThrow(entity, token, { close: attempt >= 3 });
        this._stopMovement();
        await sleep(250);

        const n = Math.min(amount - delivered, invItem.count);
        const before = countOf();
        const thrown = await this._throwOnce(entity, invItem, n);

        // 2. Отходим, чтобы не подобрать свой же предмет, и смотрим, что с дропом.
        if (thrown.drop) await this._retreatFromDrop(thrown.drop, entity);
        let picked = false;
        let leftover = null;
        for (let i = 0; i < 18; i += 1) {
          await sleep(250);
          const drops = this._myDrops(thrown.known);
          if (drops.length === 0 && countOf() < before) {
            picked = true;
            break;
          }
          if (drops.length > 0) leftover = drops[0];
          if (countOf() === before && i > 6) break; // предмет вернулся в рюкзак
        }
        if (picked) {
          delivered += before - countOf();
          sawPickup = true;
          break;
        }

        const left = before - countOf();
        if (left > 0 && leftover) {
          const distToPlayer = entity.position ? leftover.position.distanceTo(entity.position) : -1;
          this.logger.debug(
            'Дроп не у игрока (%s блоков) — калибрую бросок и повторяю, попытка %d',
            Number.isFinite(distToPlayer) ? distToPlayer.toFixed(2) : '?',
            attempt,
          );
          await this._pickupDrop(leftover);
          delivered = Math.max(0, delivered - left);
          continue;
        }
        if (left === 0) {
          this.logger.debug('Предмет вернулся ко мне — отхожу и бросаю снова (попытка %d)', attempt);
          this._throwCalib = null;
          await this._stepBackFrom(entity);
          continue;
        }
      }

      if (delivered === 0 && !sawPickup) {
        throw new ActionError(`Не смог передать ${ruLabel(itemName)}: предмет остался у меня`);
      }
      const total = delivered || amount;
      return {
        ok: true,
        player: targetName,
        item: itemName,
        tossed: total,
        verified: sawPickup,
        note: sawPickup
          ? `Передал ${ruLabel(itemName)} ×${total} игроку ${targetName}`
          : `Бросил ${ruLabel(itemName)} рядом с ${targetName}`,
      };
    });
  }

  /** Дропы, появившиеся после нашего броска. */
  _myDrops(knownIds) {
    return Object.values(this.bot.entities || {}).filter(
      (e) => e.name === 'item' && e.position && !knownIds.has(e.id),
    );
  }

  /**
   * Один бросок предмета в сторону игрока.
   * Направление полёта определяет сервер по своему (слегка запаздывающему) повороту,
   * поэтому после броска измеряем фактическое направление и дальность —
   * следующий бросок делается уже из правильной точки.
   */
  async _throwOnce(entity, invItem, count) {
    const known = new Set(
      Object.values(this.bot.entities || {})
        .filter((e) => e.name === 'item')
        .map((e) => e.id),
    );
    const target = entity.position.offset(0, 1.3, 0);
    const from = this.bot.entity.position.clone();
    try {
      await withTimeout(this.bot.lookAt(target, true), 2000, 'прицеливание');
      await sleep(350);
      // повторно: pathfinder или физика могли повернуть бота
      await withTimeout(this.bot.lookAt(target, true), 2000, 'прицеливание');
      await sleep(200);
    } catch (_) {
      /* не критично */
    }
    await withTimeout(this.bot.toss(invItem.type, null, count), 8000, 'передача предмета');

    for (let i = 0; i < 12; i += 1) {
      await sleep(150);
      const drops = this._myDrops(known);
      if (drops.length === 0) continue;
      const dropPos = drops[0].position;
      const dx = dropPos.x - from.x;
      const dz = dropPos.z - from.z;
      const len = Math.hypot(dx, dz);
      if (len > 0.2 && Number.isFinite(len)) {
        this._throwCalib = { dx: dx / len, dz: dz / len, len };
      }
      return { known, drop: drops[0] };
    }
    return { known, drop: null };
  }

  /** Отходит от брошенного предмета, чтобы случайно не подобрать его обратно. */
  async _retreatFromDrop(drop, entity) {
    if (!drop || !drop.position) return;
    const away = drop.position.minus(entity.position);
    away.y = 0;
    if (!Number.isFinite(away.x) || Math.abs(away.x) + Math.abs(away.z) < 0.1) {
      away.set(this.bot.entity.position.x - drop.position.x, 0, this.bot.entity.position.z - drop.position.z);
    }
    if (Math.abs(away.x) + Math.abs(away.z) < 0.1) away.set(1, 0, 0);
    away.normalize().scale(2.5);
    try {
      await withTimeout(this.bot.pathfinder.goto(new goals.GoalNear(
        Math.floor(drop.position.x + away.x),
        Math.floor(drop.position.y),
        Math.floor(drop.position.z + away.z),
        1,
      )), 10000, 'отход от дропа');
    } catch (_) {
      /* не критично */
    }
    this._stopMovement();
  }

  /** Подбирает выброшенный предмет обратно в рюкзак. */
  async _pickupDrop(drop) {
    if (!drop || !drop.position) return false;
    const spot = drop.position.clone();
    try {
      await withTimeout(this.bot.pathfinder.goto(new goals.GoalBlock(
        Math.floor(spot.x),
        Math.floor(spot.y),
        Math.floor(spot.z),
      )), 15000, 'подбор дропа');
    } catch (_) {
      /* не критично */
    }
    this._stopMovement();
    await sleep(600);
    return this.bot.inventory.items().length > 0;
  }

  /** Отходит от игрока на пару блоков, если стоит вплотную. */
  async _stepBackFrom(entity, distance = 2.5) {
    const target = entity.position;
    const away = this.bot.entity.position.minus(target);
    away.y = 0;
    if (!Number.isFinite(away.x) || Math.abs(away.x) + Math.abs(away.z) < 0.1) away.set(0, 0, 1);
    away.normalize().scale(Math.max(1, Number(distance) || 2.5));
    try {
      await withTimeout(this.bot.pathfinder.goto(new goals.GoalNear(
        Math.floor(target.x + away.x),
        Math.floor(target.y),
        Math.floor(target.z + away.z),
        1,
      )), 15000, 'отход');
    } catch (_) {
      /* не критично */
    }
    this._stopMovement();
    await sleep(300);
  }

  /**
   * Встаёт так, чтобы брошенный предмет упал у ног игрока.
   * Если известно фактическое направление броска (калибровка) — встаём на линии
   * «игрок минус направление × дальность», иначе подходим на 1.4–2.4 блока.
   */
  async _standForThrow(entity, token, options = {}) {
    for (let i = 0; i < 4; i += 1) {
      if (token) token.throwIfCancelled();
      const target = entity.position;
      if (!target || ![target.x, target.y, target.z].every(Number.isFinite)) return;
      const calib = options.close ? null : this._throwCalib;
      const dist = this.bot.entity.position.distanceTo(target);
      let goal = null;
      if (calib) {
        const standX = target.x - calib.dx * calib.len;
        const standZ = target.z - calib.dz * calib.len;
        const closeEnough = Math.abs(standX - this.bot.entity.position.x) < 0.7
          && Math.abs(standZ - this.bot.entity.position.z) < 0.7;
        if (closeEnough) {
          this._stopMovement();
          return;
        }
        goal = new goals.GoalBlock(Math.floor(standX), Math.floor(target.y), Math.floor(standZ));
      } else {
        const minDist = options.close ? 0.7 : 1.4;
        const maxDist = options.close ? 1.3 : 2.4;
        if (Number.isFinite(dist) && dist >= minDist && dist <= maxDist) {
          this._stopMovement();
          return;
        }
        if (!Number.isFinite(dist) || dist < minDist) {
          const away = this.bot.entity.position.minus(target);
          away.y = 0;
          if (!Number.isFinite(away.x) || Math.abs(away.x) + Math.abs(away.z) < 0.1) away.set(1, 0, 0);
          away.normalize().scale(1.8);
          goal = new goals.GoalBlock(
            Math.floor(target.x + away.x),
            Math.floor(target.y),
            Math.floor(target.z + away.z),
          );
        } else {
          goal = new goals.GoalNear(Math.floor(target.x), Math.floor(target.y), Math.floor(target.z), 2);
        }
      }
      try {
        await withTimeout(this.bot.pathfinder.goto(goal), 20000, 'позиция для передачи');
      } catch (error) {
        this.logger.debug('Позиция для передачи: %s', errorMessage(error));
      }
      this._stopMovement();
      await sleep(250);
    }
  }

  // ------------------------------------------------------------------- еда

  async _eatIfNeeded(token) {
    if (!this.connected) return false;
    const threshold = this.config.survival.eatAtFood;
    if (this.bot.food > threshold) return false;
    const foods = this.world.foods();
    if (foods.length === 0) return false;
    const foodName = foods[0].name;
    try {
      await this._equip(foodName);
      await withTimeout(this.bot.consume(), 10000, 'еда');
      return true;
    } catch (error) {
      this.logger.debug('Не поел: %s', error.message);
      return false;
    }
  }

  async eatFood(token) {
    return this._locked(token, async () => {
      if (this.bot.food >= 20) return { ok: true, food: this.bot.food, note: 'Я сыт' };
      const foods = this.world.foods();
      if (foods.length === 0) {
        return { ok: false, food: this.bot.food, error: 'В инвентаре нет еды', message: 'В инвентаре нет еды', hint: 'можно поохотиться: hunt' };
      }
      let eaten = 0;
      for (let i = 0; i < 4 && this.bot.food < 20; i += 1) {
        if (token) token.throwIfCancelled();
        const snack = this.world.foods()[0];
        if (!snack) break;
        try {
          await this._equip(snack.name);
          await withTimeout(this.bot.consume(), 10000, 'еда');
          eaten += 1;
        } catch (error) {
          throw new ActionError(`Не смог поесть ${ruLabel(snack.name)}: ${errorMessage(error)}`);
        }
        await sleep(250);
      }
      return { ok: true, food: this.bot.food, eaten, note: `Поел, еда теперь ${this.bot.food}/20` };
    });
  }

  // ---------------------------------------------------------------- охота

  async hunt({ count = 1, animal }, token) {
    const amount = Math.max(1, Math.min(Number(count) || 1, 16));
    return this._locked(token, async () => {
      const before = this._counts();
      const allowed = animal ? [String(animal).toLowerCase()] : ANIMAL_NAMES;
      await this._huntFor(amount, allowed, token);
      await sleep(400);
      const received = this._inventoryDelta(before);
      return { ok: received.length > 0, hunted: amount, received, note: received.length ? undefined : 'Туш нет рядом — попробуй explore' };
    });
  }

  async _huntFor(count, animals, token) {
    const allowed = animals && animals.length ? animals : ANIMAL_NAMES;
    const need = Math.max(1, count);
    let killed = 0;
    let attempts = 0;
    while (killed < need && attempts < need * 3 + 4) {
      attempts += 1;
      if (token) token.throwIfCancelled();
      await this._eatIfNeeded(token);
      const targets = this.world
        .entitiesByDistance({ types: new Set(['animal']), radius: 48, limit: 10 })
        .filter((e) => allowed.includes(e.name));
      if (targets.length === 0) {
        const moved = await this._exploreInternal(24, token);
        if (!moved) break;
        continue;
      }
      const target = targets[0].entity;
      try {
        await this._killEntity(target, token);
        killed += 1;
        // подойдём к месту смерти и подберём дроп
        try {
          const goal = new goals.GoalBlock(
            Math.floor(target.position.x),
            Math.floor(target.position.y),
            Math.floor(target.position.z),
          );
          await withTimeout(this.bot.pathfinder.goto(goal), 15000, 'подбор дропа');
        } catch (_) {
          /* не критично */
        }
        await sleep(600);
      } catch (error) {
        if (error instanceof CancelledError) throw error;
        this.logger.debug('Охота: %s', error.message);
      }
    }
    if (killed === 0) throw new ActionError('Не смог никого поймать — животных рядом нет');
    return killed;
  }

  /**
   * Бой «как игрок»: подходим, бьём в прыжке (критический удар), не стоим
   * столбом (стрейф), от крипера отскакиваем после удара, мало здоровья —
   * уходим, а не умираем.
   */
  async _killEntity(entity, token) {
    if (!entity || !entity.isValid) return;
    const deadline = Date.now() + 25000;
    await this._equipBestWeapon();
    let lastGoalAt = 0;
    let hits = 0;
    const isCreeper = entity.name === 'creeper';
    while (Date.now() < deadline && entity.isValid) {
      if (token) token.throwIfCancelled();
      if (!this.connected) throw new ActionError('Я не в игре');
      const hp = Number(this.bot.health) || 20;
      if (hp <= 6) {
        this._stopMovement();
        throw new ActionError('Слишком опасно: мало здоровья, отступаю');
      }
      // Толпа врагов при низком здоровье — не героим, уходим.
      if (hp <= 10 && this.world.hostiles(8).length >= 3) {
        this._stopMovement();
        throw new ActionError('Меня окружили, а здоровья мало — отступаю');
      }
      const target = entity.position;
      if (!target || ![target.x, target.y, target.z].every(Number.isFinite)) {
        await sleep(200);
        continue;
      }
      const dist = this.bot.entity.position.distanceTo(target);
      if (!Number.isFinite(dist)) {
        await sleep(200);
        continue;
      }
      if (dist > 3.0) {
        // GoalFollow в mineflayer-pathfinder 2.4.5 периодически ломает физику
        // (NaN в координатах -> кик), поэтому подходим короткими GoalNear.
        if (Date.now() - lastGoalAt > 600) {
          lastGoalAt = Date.now();
          this.bot.pathfinder.setGoal(new goals.GoalNear(
            Math.floor(target.x),
            Math.floor(target.y),
            Math.floor(target.z),
            1,
          ));
        }
        await sleep(250);
        continue;
      }
      this.bot.pathfinder.setGoal(null);
      try {
        const aim = target.offset(0, Math.max(0.6, (entity.height || 1) * 0.75), 0);
        await withTimeout(this.bot.lookAt(aim, true), 1500, 'прицеливание');
        await this._critAttack(entity);
        hits += 1;
      } catch (error) {
        this.logger.debug('Атака: %s', errorMessage(error));
      }
      // Крипер: после удара сразу назад — взрыв в упор убивает.
      if (isCreeper) {
        await this._stepBackFrom(entity, 4.5);
        await sleep(120);
        continue;
      }
      // Моб, который бьёт в ответ, — не стоим в его ударе, а смещаемся.
      await this._strafe(entity, 220);
      if (hits % 3 === 0 && hp <= 14) await this._eatIfNeeded(token);
      await sleep(180);
    }
    this._stopMovement();
    if (entity.isValid) throw new ActionError('Не смог добить цель за 25 секунд');
  }

  /**
   * Критический удар: подпрыгнуть и ударить в падении — так бьёт живой игрок.
   * Если прыжок не вышел (вода, потолок, полёт) — просто бьём.
   */
  async _critAttack(entity) {
    const bot = this.bot;
    if (!bot || !bot.entity) return;
    const vel = bot.entity.velocity || { y: 0 };
    const grounded = bot.entity.onGround !== false && Math.abs(vel.y) < 0.08;
    if (grounded) {
      bot.setControlState('jump', true);
      await sleep(90);
      bot.setControlState('jump', false);
      // Ждём падения: критический удар возможен только с летящего вниз тела.
      const until = Date.now() + 450;
      while (Date.now() < until) {
        if (!entity.isValid) break;
        const v = bot.entity && bot.entity.velocity;
        if (v && v.y < -0.06) break;
        await sleep(35);
      }
    }
    if (entity.isValid) bot.attack(entity);
  }

  /** Короткий шаг в сторону — игрок не стоит на месте под ударами. */
  async _strafe(entity, ms = 220) {
    const bot = this.bot;
    if (!bot || !bot.entity) return;
    const dir = Math.random() < 0.5 ? 'left' : 'right';
    try {
      bot.setControlState(dir, true);
      if (entity && entity.position) {
        const aim = entity.position.offset(0, Math.max(0.6, (entity.height || 1) * 0.75), 0);
        await bot.lookAt(aim, true);
      }
    } catch (_) {
      /* поворот не критичен */
    }
    await sleep(ms);
    try {
      bot.setControlState(dir, false);
    } catch (_) {
      /* уже вышли из игры */
    }
  }

  async _equipBestWeapon() {
    for (const name of WEAPON_PRIORITY) {
      if (this.bot.inventory.items().some((i) => i.name === name)) {
        try {
          await this._equip(name);
          return name;
        } catch (_) {
          /* пробуем следующее */
        }
      }
    }
    return null;
  }

  async attack({ target }, token) {
    return this._locked(token, async () => {
      let entity = null;
      let name = target || 'nearest_hostile';
      if (target && !['nearest_hostile', 'nearest', 'ближайший', 'враг', 'hostile'].includes(String(target).toLowerCase())) {
        const wanted = String(target).toLowerCase();
        const list = this.world.entitiesByDistance({ radius: 32, limit: 20 });
        const found = list.find((e) => e.name === wanted);
        if (!found) throw new ActionError(`Не вижу рядом ${target}`);
        entity = found.entity;
        name = target;
      } else {
        const hostiles = this.world.hostiles(20);
        if (hostiles.length === 0) return { ok: true, note: 'Рядом нет врагов' };
        entity = hostiles[0].entity;
        name = hostiles[0].name;
      }
      try {
        await this._killEntity(entity, token);
        return { ok: true, defeated: name, hp: Math.round(this.bot.health * 10) / 10 };
      } catch (error) {
        if (error instanceof CancelledError) throw error;
        throw new ActionError(`Не смог одолеть ${name}: ${errorMessage(error)}`);
      }
    });
  }

  _underAttack(radius = 8) {
    if (!this.connected) return false;
    if (this.bot.health < 12) {
      const hostiles = this.world.hostiles(radius);
      if (hostiles.length > 0) return true;
    }
    return false;
  }

  /**
   * Если рядом враг и здоровья мало — не сдаёмся сразу, а отбиваемся.
   * Если здоровья совсем нет — честно сообщаем, что отступаем (выживание уведёт бота).
   */
  async _defendIfNeeded(token) {
    if (!this._underAttack(8)) return false;
    const hostiles = this.world.hostiles(8);
    if (hostiles.length === 0) return false;
    const enemy = hostiles[0];
    // Крипер в упор = взрыв и смерть. Отходим, а не бьём.
    if (enemy.name === 'creeper' && enemy.distance <= 6) {
      const away = this._awayFrom(enemy.entity.position, 12);
      this.logger.warn('Крипер в %s блоках — отхожу', Math.round(enemy.distance));
      try {
        await withTimeout(
          this.bot.pathfinder.goto(new goals.GoalNear(away.x, away.y, away.z, 1)),
          8000,
          'побег от крипера',
        );
      } catch (error) {
        this._stopMovement();
      }
      throw new ActionError('Отхожу от крипера — взрыв рядом опасен');
    }
    if (this.bot.health <= 8) {
      throw new ActionError(`Меня атакуют (${enemy.name}), а здоровья мало — отступаю`);
    }
    this.logger.info('Меня атакуют (%s) — отбиваюсь', enemy.name);
    try {
      await this._killEntity(enemy.entity, token);
      return true;
    } catch (error) {
      if (error instanceof CancelledError) throw error;
      throw new ActionError(`Меня атакуют (${enemy.name}), отбиться не смог: ${errorMessage(error)}`);
    }
  }

  // ------------------------------------------------------- память и прочее

  async remember({ key, value }, token) {
    const k = String(key || '').trim().toLowerCase();
    if (!k) throw new ActionError('Нужен ключ (например, base) и значение');
    if (k === 'base' || k === 'база' || k === 'дом') {
      const pos = this.world.position();
      if (!pos) throw new ActionError('Я не в игре — не могу запомнить координаты');
      const base = this.memory.setBase({ ...pos, dimension: this.bot.game?.dimension });
      return { ok: true, base, note: `Запомнил базу: (${base.x}, ${base.y}, ${base.z})` };
    }
    this.memory.setFact(k, value == null ? null : String(value).slice(0, 500));
    return { ok: true, remembered: { [k]: value }, note: 'Запомнил' };
  }

  /** Немедленная остановка всех действий (без ожидания блокировки). */
  async stop(reason = 'по команде') {
    this._stopFollowing();
    this._stopMovement();
    this.logger.info('Стоп: %s', reason);
    return { ok: true, stopped: true, reason };
  }

  /** Запоминает позицию как базу — используется автономностью. */
  rememberBaseHere() {
    const pos = this.world.position();
    if (!pos) return null;
    return this.memory.setBase(pos);
  }
}

module.exports = { Actions, ActionError, WEAPON_PRIORITY, ANIMAL_NAMES };
