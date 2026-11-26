'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_DATA = {
  version: 1,
  owner: null,
  base: null,
  facts: {},
  history: [],
  tasks: [],
  stats: { deaths: 0, sessions: 0, tasksDone: 0, tasksFailed: 0, blocksMined: 0 },
  lastSession: null,
};

/** Долговременная память Бульбы: владелец, база, факты, история чата, задачи. */
class Memory {
  constructor(filePath, logger) {
    this.filePath = filePath;
    this.logger = logger;
    this.data = JSON.parse(JSON.stringify(DEFAULT_DATA));
    this._saveTimer = null;
    this._saving = false;
    this._dirty = false;
  }

  load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf8');
        const parsed = JSON.parse(raw);
        this.data = { ...JSON.parse(JSON.stringify(DEFAULT_DATA)), ...parsed };
        this.data.stats = { ...DEFAULT_DATA.stats, ...(parsed.stats || {}) };
        this.data.facts = parsed.facts && typeof parsed.facts === 'object' ? parsed.facts : {};
        this.data.history = Array.isArray(parsed.history) ? parsed.history : [];
        this.data.tasks = Array.isArray(parsed.tasks) ? parsed.tasks : [];
      }
    } catch (error) {
      this.logger?.warn('Память повреждена, начинаю с чистой: %s', error.message);
      this.data = JSON.parse(JSON.stringify(DEFAULT_DATA));
    }
    this.data.stats.sessions += 1;
    this.data.lastSession = new Date().toISOString();
    this.saveSoon();
    return this.data;
  }

  saveSoon() {
    this._dirty = true;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.save();
    }, 400);
    if (this._saveTimer.unref) this._saveTimer.unref();
  }

  save() {
    if (this._saving) return;
    this._saving = true;
    try {
      const dir = path.dirname(this.filePath);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
      this._dirty = false;
    } catch (error) {
      this.logger?.error('Не удалось сохранить память: %s', error.message);
    } finally {
      this._saving = false;
    }
  }

  close() {
    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveTimer = null;
    this.save();
  }

  // ---------- Владелец ----------

  getOwner() {
    return this.data.owner;
  }

  setOwner(name, note) {
    if (!name) return null;
    const now = new Date().toISOString();
    const current = this.data.owner;
    if (current && current.name && current.name.toLowerCase() === String(name).toLowerCase()) {
      if (note) current.note = note;
      this.saveSoon();
      return current;
    }
    this.data.owner = { name: String(name), since: now, note: note || '' };
    this.saveSoon();
    return this.data.owner;
  }

  // ---------- База ----------

  getBase() {
    return this.data.base;
  }

  setBase(position, label = 'дом') {
    if (!position) return null;
    this.data.base = {
      x: Math.floor(position.x),
      y: Math.floor(position.y),
      z: Math.floor(position.z),
      label,
      dimension: position.dimension || undefined,
      savedAt: new Date().toISOString(),
    };
    this.saveSoon();
    return this.data.base;
  }

  // ---------- Факты ----------

  setFact(key, value) {
    const k = String(key || '').trim().slice(0, 60);
    if (!k) return null;
    this.data.facts[k] = {
      value: typeof value === 'string' ? value.slice(0, 500) : value,
      updatedAt: new Date().toISOString(),
    };
    this.saveSoon();
    return this.data.facts[k];
  }

  getFact(key) {
    const item = this.data.facts[key];
    return item ? item.value : null;
  }

  getFacts(limit = 12) {
    return Object.entries(this.data.facts)
      .slice(-limit)
      .map(([key, item]) => ({ key, value: item.value, updatedAt: item.updatedAt }));
  }

  deleteFact(key) {
    delete this.data.facts[key];
    this.saveSoon();
  }

  // ---------- История диалога ----------

  addHistory(role, author, text) {
    const clean = String(text == null ? '' : text).slice(0, 600);
    if (!clean.trim()) return;
    this.data.history.push({
      role,
      author: author || (role === 'bot' ? 'Бульба' : 'игрок'),
      text: clean,
      ts: Date.now(),
    });
    if (this.data.history.length > 200) this.data.history.splice(0, this.data.history.length - 200);
    this.saveSoon();
  }

  getHistory(limit = 12) {
    return this.data.history.slice(-limit);
  }

  // ---------- Задачи ----------

  noteTask(record) {
    if (!record) return;
    this.data.tasks.push({ ...record, finishedAt: new Date().toISOString() });
    if (this.data.tasks.length > 30) this.data.tasks.splice(0, this.data.tasks.length - 30);
    if (record.status === 'done') this.data.stats.tasksDone += 1;
    if (record.status === 'failed') this.data.stats.tasksFailed += 1;
    this.saveSoon();
  }

  getRecentTasks(limit = 5) {
    return this.data.tasks.slice(-limit);
  }

  addStat(key, amount = 1) {
    if (key in this.data.stats) this.data.stats[key] += amount;
    this.saveSoon();
  }
}

module.exports = { Memory, DEFAULT_DATA };
