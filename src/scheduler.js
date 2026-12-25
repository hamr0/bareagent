'use strict';

const { readFileSync, writeFileSync, existsSync, renameSync, rmSync, chmodSync, statSync, realpathSync, readlinkSync } = require('node:fs');
const { dirname, resolve } = require('node:path');
const { randomBytes } = require('node:crypto');

/**
 * Time-triggered agent turns. The only way the agent acts without being messaged.
 *
 * Interface:
 *   add(job)        → jobId
 *   remove(jobId)   → void
 *   list()          → [jobs]
 *   start(handler)  → begin tick loop (handler receives due jobs)
 *   stop()          → stop tick loop
 */

/**
 * @typedef {object} Job
 * @property {number} id
 * @property {string} type
 * @property {string} schedule
 * @property {*} action
 * @property {string} status
 * @property {string} nextRun
 * @property {string} [createdAt]
 */

/**
 * @typedef {object} SchedulerOptions
 * @property {string|null} [file] - Path to JSON persistence file.
 * @property {number} [interval=60000] - Tick interval in ms.
 * @property {((err: any, job: Job) => void)|null} [onError] - Handler errors callback.
 */

class Scheduler {
  /**
   * @param {SchedulerOptions} [options={}]
   * @when you need to fire agent turns on a schedule — cron expressions or relative intervals — driven by a periodic tick
   * @fails an errored job routes to the onError handler and never crashes the tick loop; a malformed cron/interval, or a cron schedule without the optional cron-parser package, is rejected when the job is added.
   * @example
   *   const sched = new Scheduler({ interval: 60000 });
   *   // type defaults to 'once'; a cron schedule needs the optional cron-parser package
   *   sched.add({ schedule: '0 * * * *', action: 'poll', type: 'recurring' });
   *   sched.start(async (job) => console.log(job.action));
   */
  constructor(options = {}) {
    this._file = options.file || null;
    this._interval = options.interval || 60000;
    this.onError = options.onError || null;
    /** @type {Job[]} */
    this._jobs = this._file && existsSync(this._file)
      ? JSON.parse(readFileSync(this._file, 'utf8'))
      : [];
    /** @type {NodeJS.Timeout|null} */
    this._timer = null;
    /** @type {Set<number>} */
    this._running = new Set();
    this._nextId = this._jobs.length
      ? this._jobs.reduce((/** @type {number} */ max, /** @type {Job} */ j) => Math.max(max, j.id), 0) + 1
      : 1;
  }

  /**
   * Write a sibling temp file, then rename it over the jobs file: a failed or killed write
   * leaves the old file whole. No fsync, so power loss is not covered. A jobs file that is
   * itself a mount point cannot be renamed over (EBUSY), so it is written in place instead.
   * @param {Job[]} [jobs] - The list to write; defaults to the current one.
   * @private
   */
  _save(jobs = this._jobs) {
    if (!this._file) return;
    let target = this._file;
    /** @type {number|undefined} */
    let mode;
    try {
      // Rename onto the real file, so a symlinked jobs file stays a symlink.
      target = realpathSync(this._file);
      mode = statSync(target).mode & 0o777;
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') throw err;
      // No file yet. Follow a dangling symlink, so its target is created.
      for (let hops = 0; ; hops++) {
        let next;
        try {
          next = resolve(realpathSync(dirname(target)), readlinkSync(target));
        } catch { break; /* target is not a link */ }
        // resolve() drops `..` lexically, so a link can lead back to itself.
        if (hops === 40) {
          throw Object.assign(new Error(`[Scheduler] Too many symbolic links: ${this._file}`), { code: 'ELOOP' });
        }
        target = next;
      }
    }
    const tmp = `${target}.${randomBytes(9).toString('hex')}.tmp`;
    const json = JSON.stringify(jobs, null, 2);
    try {
      // 'wx' never follows or clobbers a file already at the temp path. Over an existing file,
      // start owner-only and then copy its mode; a new file gets the usual 0666 less the umask.
      writeFileSync(tmp, json, { flag: 'wx', mode: mode === undefined ? 0o666 : 0o600 });
      if (mode !== undefined) chmodSync(tmp, mode);
      try {
        renameSync(tmp, target);
      } catch (err) {
        if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'EBUSY') throw err;
        // A mount point: a failed write here can leave the file partly written.
        writeFileSync(target, json);
        try { rmSync(tmp, { force: true }); } catch { /* the jobs are saved */ }
      }
    } catch (err) {
      try { rmSync(tmp, { force: true }); } catch { /* keep the first error */ }
      throw err;
    }
  }

  /**
   * Hand an error to onError. Neither a throw nor a rejection from it may escape the tick.
   * @param {unknown} err
   * @param {Job} job
   * @param {string} [warning] - `console.warn`ed with the error message when onError is not a function.
   * @private
   */
  _report(err, job, warning) {
    if (typeof this.onError !== 'function') {
      if (warning) console.warn(`[Scheduler] ${warning}: ${/** @type {Error} */ (err).message}`);
      return;
    }
    try {
      Promise.resolve(this.onError(err, job)).catch(() => {});
    } catch { /* swallow onError throws */ }
  }

  /**
   * Add a job. A failed save throws and leaves the in-memory job list unchanged.
   * @param {{ type?: string, schedule: string, action: * }} job
   */
  add(job) {
    const id = this._nextId++;
    const nextRun = this._parseSchedule(job.schedule);
    const entry = {
      id,
      type: job.type || 'once',
      schedule: job.schedule,
      action: job.action,
      status: 'active',
      nextRun: nextRun.toISOString(),
      createdAt: new Date().toISOString(),
    };
    this._save([...this._jobs, entry]);
    // push, not reassign: a running tick iterates this array.
    this._jobs.push(entry);
    return id;
  }

  /**
   * Remove a job. A failed save throws and leaves the in-memory job list unchanged.
   * @param {number} jobId
   */
  remove(jobId) {
    const jobs = this._jobs.filter((/** @type {Job} */ j) => j.id !== jobId);
    this._save(jobs);
    this._jobs = jobs;
  }

  list() {
    return this._jobs.map((/** @type {Job} */ j) => ({ ...j }));
  }

  /**
   * Begin the tick loop. Calls `handler(job)` for each due job every tick interval.
   *
   * - `handler` is called with the full job object: `{ id, type, schedule, action, status, nextRun }`.
   * - Jobs that are still running (handler hasn't resolved) are skipped on subsequent ticks
   *   via the internal `_running` Set — this prevents overlapping executions of the same job.
   * - Within a single tick, due jobs are executed sequentially (awaited one at a time).
   * - If a handler throws, the error is passed to `onError(err, job)` if configured.
   *   The tick loop continues to the next job — handler errors never crash the scheduler.
   * - If a recurring job cannot be rescheduled, its `status` becomes `'failed'` and it never
   *   runs again (remove it and add it again). The error goes to `onError`, or to `console.warn`.
   * - If saving the job file fails, the error goes to `onError`, or to `console.warn` (the file
   *   is stale, so a job may run again after a restart). The loop continues.
   * - A throwing or rejecting `onError` is ignored.
   *
   * @param {(job: object) => Promise<void>} handler - Async function called for each due job.
   */
  start(handler) {
    if (this._timer) return;
    this._running = new Set();
    const tick = async () => {
      const now = new Date();
      for (const job of this._jobs) {
        if (!this._jobs.includes(job)) continue; // removed during this tick
        if (job.status !== 'active') continue;
        if (this._running.has(job.id)) continue;
        if (new Date(job.nextRun) > now) continue;
        this._running.add(job.id);
        try {
          await handler(job);
        } catch (err) {
          this._report(err, job);
        } finally {
          this._running.delete(job.id);
          if (job.type === 'once') {
            job.status = 'done';
          } else {
            try {
              job.nextRun = this._parseSchedule(job.schedule).toISOString();
            } catch (err) {
              job.status = 'failed';
              this._report(err, job, `Job ${job.id} failed and will not run again`);
            }
          }
          try {
            this._save();
          } catch (err) {
            this._report(err, job, `Could not save the jobs file; job ${job.id} may run again after a restart`);
          }
        }
      }
    };
    tick();
    this._timer = setInterval(tick, this._interval);
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  /**
   * @param {string} schedule - Relative ('5s','30m','2h','1d') or cron expression.
   * @returns {Date} The next run time.
   * @throws {Error} `[Scheduler] Cannot parse schedule` — when format is not recognized.
   * @throws {Error} `[Scheduler] Cron schedule ... needs the optional \`cron-parser\` package` — cron schedule, package not installed.
   * @throws {Error} `[Scheduler] Unsupported \`cron-parser\` version` — installed package lacks the v5 API.
   * @private
   */
  _parseSchedule(schedule) {
    // Relative: '5s', '30m', '2h', '1d'
    const rel = schedule.match(/^(\d+)(s|m|h|d)$/);
    if (rel) {
      const [, n, unit] = rel;
      /** @type {Record<string, number>} */
      const units = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
      const ms = units[unit];
      return new Date(Date.now() + Number(n) * ms);
    }
    // Cron: cron-parser is an optionalDependency, so load it only when needed.
    let CronExpressionParser;
    try {
      ({ CronExpressionParser } = require('cron-parser'));
    } catch (err) {
      // Only cron-parser itself being absent; a broken install surfaces as-is.
      const { code, message } = /** @type {NodeJS.ErrnoException} */ (err);
      if (code !== 'MODULE_NOT_FOUND' || !message.includes("'cron-parser'")) throw err;
      throw new Error(`[Scheduler] Cron schedule "${schedule}" needs the optional \`cron-parser\` package: npm install cron-parser@^5`, { cause: err });
    }
    if (typeof CronExpressionParser?.parse !== 'function') {
      throw new Error('[Scheduler] Unsupported `cron-parser` version: CronExpressionParser.parse is missing (need ^5).');
    }
    try {
      return CronExpressionParser.parse(schedule).next().toDate();
    } catch (err) {
      throw new Error(`[Scheduler] Cannot parse schedule: "${schedule}". Use relative (5s/30m/2h/1d) or cron expression.`, { cause: err });
    }
  }
}

module.exports = { Scheduler };
