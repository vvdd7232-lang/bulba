'use strict';

const { EventEmitter } = require('events');
const { CancelToken, CancelledError, sleep, errorMessage, formatDuration } = require('./utils');

const STATUS_RU = {
  queued: 'в очереди',
  running: 'выполняется',
  done: 'готово',
  failed: 'ошибка',
  cancelled: 'отменено',
};

let taskCounter = 0;

class Task {
  constructor({ type, title, request, player, run, timeoutMs, maxAttempts = 1 }) {
    taskCounter += 1;
    this.id = `${type}-${Date.now().toString(36)}-${taskCounter}`;
    this.type = type;
    this.title = String(title || '').slice(0, 160);
    this.request = request || '';
    this.player = player || null;
    this.run = run;
    this.timeoutMs = timeoutMs;
    this.maxAttempts = Math.max(1, maxAttempts);
    this.attempt = 1;
    this.status = 'queued';
    this.createdAt = Date.now();
    this.startedAt = null;
    this.finishedAt = null;
    this.token = new CancelToken();
    this.steps = [];
    this.error = null;
    this.plan = null;
    this.result = null;
  }

  describe() {
    const attempt = this.attempt > 1 ? `, попытка ${this.attempt}` : '';
    return `${this.title} [${STATUS_RU[this.status] || this.status}${attempt}]`;
  }

  step(text) {
    this.steps.push({ text: String(text).slice(0, 240), at: Date.now() });
    if (this.steps.length > 80) this.steps.splice(0, this.steps.length - 80);
  }

  lastStepAt() {
    return this.steps.length ? this.steps[this.steps.length - 1].at : this.startedAt || this.createdAt;
  }

  cancel(reason = 'отменено', { retry = false } = {}) {
    if (['done', 'failed', 'cancelled'].includes(this.status)) return;
    this._retryOnCancel = !!retry;
    this.token.cancel(reason);
  }

  toRecord() {
    return {
      id: this.id,
      type: this.type,
      title: this.title,
      player: this.player,
      status: this.status,
      attempts: this.attempt,
      duration: this.finishedAt && this.startedAt ? formatDuration(this.finishedAt - this.startedAt) : null,
      steps: this.steps.slice(-8).map((s) => s.text),
      error: this.error,
      result: this.result ? { reply: this.result.reply || null } : null,
    };
  }
}

/** TaskManager — очередь задач, отмена, таймауты, повторные попытки. */
class TaskManager extends EventEmitter {
  constructor({ logger, memory, config }) {
    super();
    this.logger = logger;
    this.memory = memory;
    this.config = config;
    this.queue = [];
    this.active = null;
    this.maxQueue = 4;
    this._pumpScheduled = false;
    this.stopped = false;
  }

  _userBusy() {
    return (this.active && this.active.type === 'user') || this.queue.some((t) => t.type === 'user');
  }

  /** Запрос от владельца. Автономная задача уступает место. */
  submitUser({ title, request, player, run }) {
    if (this.stopped) return { accepted: false, reason: 'Бот выключается' };
    if (this.queue.length >= this.maxQueue) {
      return { accepted: false, reason: 'У меня уже очередь задач, подожди немного 🥔' };
    }
    if (this.active && this.active.type === 'autonomy') {
      this.logger.info('Откладываю автономное действие ради игрока');
      this.active.cancel('уступил место задаче игрока');
    }
    const task = new Task({
      type: 'user',
      title,
      request,
      player,
      run,
      timeoutMs: this.config.agent.taskTimeoutMs,
      maxAttempts: this.config.agent.taskAttempts,
    });
    this.queue.push(task);
    this.logger.info('Задача в очереди: %s (%s)', task.title, task.id);
    this.emit('queued', task);
    this._pump();
    return { accepted: true, task };
  }

  /** Автономное действие: только если игрок ничего не просил. */
  submitAutonomy({ title, run, timeoutMs }) {
    if (this.stopped) return { accepted: false, reason: 'Бот выключается' };
    if (this._userBusy() || this.active) return { accepted: false, reason: 'Сейчас занят' };
    const task = new Task({
      type: 'autonomy',
      title,
      run,
      timeoutMs: Math.max(10000, Number(timeoutMs) || this.config.autonomy.maxTaskMs),
      maxAttempts: 1,
    });
    this.queue.push(task);
    this._pump();
    return { accepted: true, task };
  }

  cancelActive(reason = 'отменено', options = {}) {
    if (!this.active) return false;
    this.logger.info('Отмена задачи %s: %s', this.active.id, reason);
    this.active.cancel(reason, options);
    this.emit('cancelled', this.active, reason);
    return true;
  }

  cancel(id, reason = 'отменено') {
    const queued = this.queue.find((t) => t.id === id);
    if (queued) {
      queued.status = 'cancelled';
      queued.error = reason;
      this.queue = this.queue.filter((t) => t !== queued);
      this.logger.info('Задача %s удалена из очереди', id);
      return true;
    }
    if (this.active && this.active.id === id) return this.cancelActive(reason);
    return false;
  }

  cancelAll(reason = 'остановка') {
    for (const task of [...this.queue]) {
      task.status = 'cancelled';
      task.error = reason;
    }
    this.queue = [];
    this.cancelActive(reason);
  }

  get busy() {
    return !!(this.active || this.queue.length);
  }

  _pump() {
    if (this._pumpScheduled) return;
    this._pumpScheduled = true;
    setImmediate(() => {
      this._pumpScheduled = false;
      if (this.active || this.stopped) return;
      let task = this.queue.shift();
      while (task && task.status === 'cancelled' && this.queue.length > 0) task = this.queue.shift();
      if (!task || task.status === 'cancelled') return;
      this._run(task).catch((error) => this.logger.error('TaskManager: %s', error.stack || error.message));
    });
  }

  async _run(task) {
    this.active = task;
    task.status = 'running';
    task.startedAt = Date.now();
    task.token = new CancelToken();
    const timeout = Math.max(10000, task.timeoutMs || this.config.agent.taskTimeoutMs);
    const timer = setTimeout(() => {
      this.logger.warn('Задача %s превысила лимит времени (%s)', task.id, formatDuration(timeout));
      task.cancel('таймаут задачи', { retry: false });
    }, timeout);
    if (timer.unref) timer.unref();
    this.emit('started', task);
    this.logger.info('Старт задачи: %s', task.describe());

    try {
      // eslint-disable-next-line no-constant-condition
      while (true) {
        try {
          const result = await task.run(task);
          task.result = result || {};
          task.status = 'done';
          break;
        } catch (error) {
          if (error instanceof CancelledError || task.token.cancelled) {
            const reason = task.token.reason || errorMessage(error);
            const retryStuck = task._retryOnCancel && /застрял|завис/i.test(String(reason));
            if (retryStuck && task.attempt < task.maxAttempts) {
              task.attempt += 1;
              task.error = reason;
              task.token = new CancelToken();
              task.step(`повтор после зависания: ${reason}`);
              await sleep(1500);
              continue;
            }
            task.status = 'cancelled';
            task.error = reason;
            break;
          }
          task.error = errorMessage(error);
          this.logger.warn('Задача %s упала: %s', task.id, task.error);
          if (task.attempt < task.maxAttempts) {
            task.attempt += 1;
            task.token = new CancelToken();
            task.step(`повтор после ошибки: ${task.error}`);
            await sleep(1200);
            continue;
          }
          task.status = 'failed';
          break;
        }
      }
    } finally {
      clearTimeout(timer);
      task.finishedAt = Date.now();
      this.active = null;
      this.memory?.noteTask(task.toRecord());
      this.logger.info('Задача %s: %s', task.id, STATUS_RU[task.status] || task.status);
      this.emit('finished', task);
      this._pump();
    }
  }

  snapshot() {
    return {
      active: this.active ? this.active.describe() : null,
      queue: this.queue.map((t) => t.title),
    };
  }

  stop() {
    this.stopped = true;
    this.cancelAll('бот выключается');
  }
}

module.exports = { TaskManager, Task, STATUS_RU };
