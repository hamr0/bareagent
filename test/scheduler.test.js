'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const Module = require('node:module');
const { Scheduler } = require('../src/scheduler');

describe('Scheduler', () => {
  let dir;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bareagent-sched-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('adds a job and returns an id', () => {
    const sched = new Scheduler();
    const id = sched.add({ schedule: '1h', action: 'check email', type: 'once' });
    assert.equal(typeof id, 'number');
    const jobs = sched.list();
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].action, 'check email');
    assert.equal(jobs[0].status, 'active');
  });

  it('defaults type to once', () => {
    const sched = new Scheduler();
    sched.add({ schedule: '30m', action: 'test' });
    assert.equal(sched.list()[0].type, 'once');
  });

  it('removes a job', () => {
    const sched = new Scheduler();
    const id = sched.add({ schedule: '1h', action: 'test' });
    sched.remove(id);
    assert.equal(sched.list().length, 0);
  });

  it('parses relative schedule: seconds', () => {
    const sched = new Scheduler();
    const before = Date.now();
    sched.add({ schedule: '5s', action: 'test' });
    const nextRun = new Date(sched.list()[0].nextRun).getTime();
    assert.ok(nextRun >= before + 4000);
    assert.ok(nextRun <= before + 6000);
  });

  it('parses relative schedule: minutes', () => {
    const sched = new Scheduler();
    const before = Date.now();
    sched.add({ schedule: '30m', action: 'test' });
    const nextRun = new Date(sched.list()[0].nextRun).getTime();
    assert.ok(nextRun >= before + 29 * 60000);
  });

  it('parses relative schedule: hours', () => {
    const sched = new Scheduler();
    const before = Date.now();
    sched.add({ schedule: '2h', action: 'test' });
    const nextRun = new Date(sched.list()[0].nextRun).getTime();
    assert.ok(nextRun >= before + 119 * 60000);
  });

  it('parses cron schedule', () => {
    const sched = new Scheduler();
    sched.add({ schedule: '0 7 * * 1-5', action: 'morning briefing', type: 'recurring' });
    const job = sched.list()[0];
    assert.ok(job.nextRun);
    const next = new Date(job.nextRun);
    assert.equal(next.getHours(), 7);
    assert.equal(next.getMinutes(), 0);
    // Should be a weekday (1-5)
    const day = next.getDay();
    assert.ok(day >= 1 && day <= 5, `Expected weekday, got ${day}`);
  });

  it('throws on invalid schedule', () => {
    const sched = new Scheduler();
    assert.throws(
      () => sched.add({ schedule: 'banana', action: 'test' }),
      /Cannot parse schedule/
    );
  });

  it('computes the cron next run from the expression', () => {
    const sched = new Scheduler();
    const before = Date.now();
    sched.add({ schedule: '30 14 * * 3', action: 'test' });
    const next = new Date(sched.list()[0].nextRun);
    assert.equal(next.getHours(), 14);
    assert.equal(next.getMinutes(), 30);
    assert.equal(next.getDay(), 3);
    assert.ok(next.getTime() > before && next.getTime() <= before + 8 * 86400000);
  });

  it('keeps the parser error as cause for a bad cron expression', () => {
    const schedule = '99 * * * *';
    assert.throws(
      () => new Scheduler().add({ schedule, action: 'test' }),
      (err) => {
        assert.equal(err.message, `[Scheduler] Cannot parse schedule: "${schedule}". Use relative (5s/30m/2h/1d) or cron expression.`);
        assert.match(err.cause.message, /99/);
        return true;
      }
    );
  });

  // Replaces what require('cron-parser') yields, without touching node_modules.
  const stubCronParser = (t, load) => {
    const realLoad = Module._load;
    t.mock.method(Module, '_load', function (request, ...rest) {
      return request === 'cron-parser' ? load() : realLoad.call(this, request, ...rest);
    });
  };

  const notFound = (name) => () => {
    throw Object.assign(new Error(`Cannot find module '${name}'`), { code: 'MODULE_NOT_FOUND' });
  };

  it('says the optional package is needed when cron-parser is missing', (t) => {
    stubCronParser(t, notFound('cron-parser'));
    assert.throws(
      () => new Scheduler().add({ schedule: '0 7 * * *', action: 'test' }),
      (err) => {
        assert.match(err.message, /needs the optional `cron-parser` package/);
        assert.doesNotMatch(err.message, /Cannot parse/);
        assert.equal(err.cause.code, 'MODULE_NOT_FOUND');
        return true;
      }
    );
  });

  it('does not report a broken install or wrong version as a bad schedule', (t) => {
    let load = notFound('luxon');
    stubCronParser(t, () => load());
    const add = () => new Scheduler().add({ schedule: '0 7 * * *', action: 'test' });
    assert.throws(add, { message: "Cannot find module 'luxon'" });
    load = () => ({});
    assert.throws(add, /Unsupported `cron-parser` version/);
  });

  it('start runs due jobs', async () => {
    const sched = new Scheduler({ interval: 50 });
    sched.add({ schedule: '0s', action: 'immediate', type: 'once' });

    const ran = [];
    sched.start((job) => { ran.push(job.action); });

    // Wait for tick
    await new Promise(r => setTimeout(r, 100));
    sched.stop();

    assert.equal(ran.length, 1);
    assert.equal(ran[0], 'immediate');
    // One-shot job should be done
    assert.equal(sched.list()[0].status, 'done');
  });

  it('start skips future jobs', async () => {
    const sched = new Scheduler({ interval: 50 });
    sched.add({ schedule: '1h', action: 'future', type: 'once' });

    const ran = [];
    sched.start((job) => { ran.push(job.action); });
    await new Promise(r => setTimeout(r, 100));
    sched.stop();

    assert.equal(ran.length, 0);
    assert.equal(sched.list()[0].status, 'active');
  });

  it('recurring jobs get next run updated', async () => {
    const sched = new Scheduler({ interval: 50 });
    sched.add({ schedule: '5s', action: 'recur', type: 'recurring' });
    // Manually set nextRun to past
    sched._jobs[0].nextRun = new Date(Date.now() - 1000).toISOString();

    const ran = [];
    sched.start((job) => { ran.push(job.action); });
    await new Promise(r => setTimeout(r, 100));
    sched.stop();

    assert.equal(ran.length, 1);
    assert.equal(sched.list()[0].status, 'active');
    // nextRun should be in the future now
    const nextRun = new Date(sched.list()[0].nextRun).getTime();
    assert.ok(nextRun > Date.now());
  });

  it('persists jobs to file', () => {
    const file = join(dir, 'jobs.json');
    const sched = new Scheduler({ file });
    sched.add({ schedule: '1h', action: 'persist test' });

    const data = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(data.length, 1);
    assert.equal(data[0].action, 'persist test');
  });

  it('loads jobs from file on construction', () => {
    const file = join(dir, 'jobs.json');
    const sched1 = new Scheduler({ file });
    sched1.add({ schedule: '1h', action: 'saved job' });

    const sched2 = new Scheduler({ file });
    assert.equal(sched2.list().length, 1);
    assert.equal(sched2.list()[0].action, 'saved job');
  });

  it('stop is idempotent', () => {
    const sched = new Scheduler();
    sched.stop(); // no-op
    sched.start(() => {});
    sched.stop();
    sched.stop(); // no-op again
  });

  it('list returns copies (not references)', () => {
    const sched = new Scheduler();
    sched.add({ schedule: '1h', action: 'test' });
    const jobs = sched.list();
    jobs[0].action = 'mutated';
    assert.equal(sched.list()[0].action, 'test');
  });

  it('handler errors do not crash tick loop', async () => {
    const sched = new Scheduler({ interval: 50 });
    sched.add({ schedule: '0s', action: 'crash', type: 'once' });
    sched.add({ schedule: '0s', action: 'ok', type: 'once' });

    // Set both to past
    sched._jobs[1].nextRun = new Date(Date.now() - 1000).toISOString();

    const ran = [];
    sched.start((job) => {
      if (job.action === 'crash') throw new Error('boom');
      ran.push(job.action);
    });
    await new Promise(r => setTimeout(r, 100));
    sched.stop();

    assert.equal(ran.length, 1);
    assert.equal(ran[0], 'ok');
  });

  it('onError receives error and job when handler throws', async () => {
    const errors = [];
    const sched = new Scheduler({
      interval: 50,
      onError: (err, job) => errors.push({ message: err.message, action: job.action }),
    });
    sched.add({ schedule: '0s', action: 'fail-job', type: 'once' });

    sched.start(() => { throw new Error('handler broke'); });
    await new Promise(r => setTimeout(r, 100));
    sched.stop();

    assert.equal(errors.length, 1);
    assert.equal(errors[0].message, 'handler broke');
    assert.equal(errors[0].action, 'fail-job');
  });

  it('overlap prevention skips job still running on next tick', async () => {
    const sched = new Scheduler({ interval: 30 });
    sched.add({ schedule: '0s', action: 'slow', type: 'recurring' });

    let callCount = 0;
    sched.start(async () => {
      callCount++;
      // Simulate slow handler that outlasts several tick intervals
      await new Promise(r => setTimeout(r, 300));
    });

    // Wait <handler duration so the handler is still running when we stop —
    // ticks at 0/30/60/90 see it as in-flight and skip. Closing this window
    // close to the 100ms handler boundary used to race the t=120 tick.
    await new Promise(r => setTimeout(r, 100));
    sched.stop();

    // Only called once — subsequent ticks saw _running and skipped.
    assert.equal(callCount, 1);
  });
});
