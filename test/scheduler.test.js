'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { mkdtempSync, mkdirSync, rmSync, readFileSync, readdirSync, writeFileSync, chmodSync, statSync, symlinkSync, lstatSync } = fs;
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { spawnSync } = require('node:child_process');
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

  // Polls instead of sleeping a fixed time, so a loaded machine does not flake.
  const waitFor = async (cond) => {
    const deadline = Date.now() + 5000;
    while (!cond()) {
      assert.ok(Date.now() < deadline, 'timed out waiting for the tick loop');
      await new Promise(r => setTimeout(r, 10));
    }
  };

  const past = () => new Date(Date.now() - 1000).toISOString();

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

  // A missing parent folder makes the save fail for any user (chmod would not stop root).
  it('a failed add leaves no job behind, so it never runs', async (t) => {
    const sched = new Scheduler({ file: join(dir, 'missing', 'jobs.json'), interval: 20 });
    t.after(() => sched.stop());
    assert.throws(() => sched.add({ schedule: '0s', action: 'x' }), { code: 'ENOENT' });
    assert.deepEqual(sched.list(), []);

    let runs = 0;
    sched.start(() => { runs++; });
    await new Promise(r => setTimeout(r, 80));
    assert.equal(runs, 0);
  });

  it('a retry after a failed add yields exactly one job', () => {
    const file = join(dir, 'missing', 'jobs.json');
    const sched = new Scheduler({ file });
    assert.throws(() => sched.add({ schedule: '1h', action: 'x' }), { code: 'ENOENT' });
    mkdirSync(join(dir, 'missing'));
    const id = sched.add({ schedule: '1h', action: 'x' });
    assert.deepEqual(sched.list().map(j => j.id), [id]);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).map(j => j.id), [id]);
  });

  it('a failed remove keeps the job, and a later remove works', () => {
    const folder = join(dir, 'sub');
    mkdirSync(folder);
    const file = join(folder, 'jobs.json');
    const sched = new Scheduler({ file });
    const id = sched.add({ schedule: '1h', action: 'x' });
    rmSync(folder, { recursive: true });
    assert.throws(() => sched.remove(id), { code: 'ENOENT' });
    assert.deepEqual(sched.list().map(j => j.id), [id]);

    mkdirSync(folder);
    sched.remove(id);
    assert.deepEqual(sched.list(), []);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), []);
  });

  it('a due job removed during a tick does not run in that tick', async (t) => {
    const sched = new Scheduler();
    t.after(() => sched.stop());
    sched.add({ schedule: '0s', action: 'first' });
    const second = sched.add({ schedule: '0s', action: 'second' });

    const ran = [];
    sched.start((job) => {
      ran.push(job.action);
      if (job.action === 'first') sched.remove(second);
    });
    await waitFor(() => sched.list()[0].status === 'done');
    await new Promise(r => setTimeout(r, 50));

    assert.deepEqual(ran, ['first']);
  });

  // scheduler.js takes fs apart at load, so stub fs first and then load a fresh copy.
  const freshScheduler = (t) => {
    const modulePath = require.resolve('../src/scheduler');
    const cached = require.cache[modulePath];
    delete require.cache[modulePath];
    t.after(() => { require.cache[modulePath] = cached; });
    return require(modulePath).Scheduler;
  };

  const failWith = (code) => () => { throw Object.assign(new Error(code), { code }); };

  it('a save that fails partway leaves the old file whole and no temp behind', (t) => {
    const file = join(dir, 'jobs.json');
    new Scheduler({ file }).add({ schedule: '1h', action: 'keep me' });
    const before = readFileSync(file);

    // A full disk: part of the data lands, then ENOSPC.
    const real = fs.writeFileSync;
    t.mock.method(fs, 'writeFileSync', (path, data, options) => {
      real(path, data.slice(0, 10), options);
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    });
    const Stubbed = freshScheduler(t);

    assert.throws(() => new Stubbed({ file }).add({ schedule: '1h', action: 'lost' }), { code: 'ENOSPC' });
    assert.deepEqual(readFileSync(file), before);
    assert.deepEqual(readdirSync(dir), ['jobs.json']);
  });

  it('a jobs file that cannot be renamed over (EBUSY, a mount point) is written in place', (t) => {
    const file = join(dir, 'jobs.json');
    writeFileSync(file, '[]');
    t.mock.method(fs, 'renameSync', failWith('EBUSY'));
    const Stubbed = freshScheduler(t);

    new Stubbed({ file }).add({ schedule: '1h', action: 'saved' });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).map(j => j.action), ['saved']);
    assert.deepEqual(readdirSync(dir), ['jobs.json']);
  });

  // The temp name must not grow from the jobs file name: 255 bytes is the usual limit.
  it('a jobs file with a 255-byte name saves twice and leaves no temp behind', () => {
    const name = `${'j'.repeat(250)}.json`;
    const sched = new Scheduler({ file: join(dir, name) });
    sched.add({ schedule: '1h', action: 'first' });
    sched.add({ schedule: '1h', action: 'second' }); // the file exists now: temp and rename
    assert.equal(JSON.parse(readFileSync(join(dir, name), 'utf8')).length, 2);
    assert.deepEqual(readdirSync(dir), [name]);
  });

  it('a failed in-place write after EBUSY throws its own error and leaves no temp', (t) => {
    const file = join(dir, 'jobs.json');
    writeFileSync(file, '[]');
    t.mock.method(fs, 'renameSync', failWith('EBUSY'));
    const real = fs.writeFileSync;
    t.mock.method(fs, 'writeFileSync', (path, data, options) => {
      if (!String(path).endsWith('.tmp')) failWith('ENOSPC')();
      real(path, data, options);
    });
    const Stubbed = freshScheduler(t);

    assert.throws(() => new Stubbed({ file }).add({ schedule: '1h', action: 'lost' }), { code: 'ENOSPC' });
    assert.deepEqual(readdirSync(dir), ['jobs.json']);
  });

  it('any other rename failure still throws and keeps the old file', (t) => {
    const file = join(dir, 'jobs.json');
    writeFileSync(file, '[]');
    t.mock.method(fs, 'renameSync', failWith('EIO'));
    const Stubbed = freshScheduler(t);

    assert.throws(() => new Stubbed({ file }).add({ schedule: '1h', action: 'lost' }), { code: 'EIO' });
    assert.equal(readFileSync(file, 'utf8'), '[]');
    assert.deepEqual(readdirSync(dir), ['jobs.json']);
  });

  const posixOnly = { skip: process.platform === 'win32' && 'POSIX modes and symlinks' };

  // In a child with a timeout: the save is synchronous, so a loop would hang the test runner.
  it('a symlink that resolves back to itself fails the save and is kept', posixOnly, () => {
    const link = join(dir, 'jobs.json');
    symlinkSync('missing/../jobs.json', link);
    const script = `
      const { Scheduler } = require(process.argv[1]);
      try { new Scheduler({ file: process.argv[2] }).add({ schedule: '1h', action: 'x' }); }
      catch (err) { process.stdout.write(err.code); }`;
    const r = spawnSync(process.execPath, ['-e', script, require.resolve('../src/scheduler'), link],
      { encoding: 'utf8', timeout: 10000 });
    assert.equal(r.status, 0, `signal=${r.signal} ${r.stderr}`);
    assert.equal(r.stdout, 'ENOENT');
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.deepEqual(readdirSync(dir), ['jobs.json']);
  });

  // `cur/..` is releases/, not dir: only the OS resolves it that way.
  const linkThroughDirLink = () => {
    mkdirSync(join(dir, 'releases', 'v1'), { recursive: true });
    symlinkSync('releases/v1', join(dir, 'cur'));
    const link = join(dir, 'jobs.json');
    symlinkSync('cur/../state.json', link);
    writeFileSync(join(dir, 'state.json'), 'unrelated');
    return link;
  };

  it('a symlink with `..` after a directory link saves to the file the OS reads', posixOnly, () => {
    const link = linkThroughDirLink();
    writeFileSync(join(dir, 'releases', 'state.json'), '[]');
    new Scheduler({ file: link }).add({ schedule: '1h', action: 'x' });
    assert.equal(JSON.parse(readFileSync(join(dir, 'releases', 'state.json'), 'utf8')).length, 1);
    assert.equal(readFileSync(join(dir, 'state.json'), 'utf8'), 'unrelated');
    assert.ok(lstatSync(link).isSymbolicLink());
  });

  it('a dangling symlink with `..` after a directory link creates the file the OS reads', posixOnly, () => {
    const link = linkThroughDirLink();
    new Scheduler({ file: link }).add({ schedule: '1h', action: 'x' });
    assert.deepEqual(new Scheduler({ file: link }).list().map(j => j.action), ['x']);
    assert.equal(JSON.parse(readFileSync(join(dir, 'releases', 'state.json'), 'utf8')).length, 1);
    assert.equal(readFileSync(join(dir, 'state.json'), 'utf8'), 'unrelated');
  });

  // Root ignores directory permissions.
  const needsPermissions = { skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'needs POSIX permissions, not root' };

  it('a jobs file in a directory that is not writable still saves', needsPermissions, () => {
    const folder = join(dir, 'locked');
    mkdirSync(folder);
    const file = join(folder, 'jobs.json');
    writeFileSync(file, '[]');
    chmodSync(folder, 0o555);
    // finally, not t.after: afterEach removes the folder before t.after runs.
    try {
      new Scheduler({ file }).add({ schedule: '1h', action: 'saved' });
      assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).map(j => j.action), ['saved']);
      assert.deepEqual(readdirSync(folder), ['jobs.json']);
    } finally {
      chmodSync(folder, 0o755);
    }
  });

  const useUmask = (t, mask) => {
    const old = process.umask(mask);
    t.after(() => process.umask(old));
  };

  it('a save keeps the mode of an existing jobs file, even bits the umask would drop', posixOnly, (t) => {
    useUmask(t, 0o022);
    const file = join(dir, 'jobs.json');
    writeFileSync(file, '[]');
    for (const mode of [0o666, 0o600]) {
      chmodSync(file, mode);
      new Scheduler({ file }).add({ schedule: '1h', action: 'x' });
      assert.equal(statSync(file).mode & 0o777, mode);
    }
  });

  it('a new jobs file gets the usual mode (0666 less the umask)', posixOnly, (t) => {
    useUmask(t, 0o002);
    const file = join(dir, 'jobs.json');
    new Scheduler({ file }).add({ schedule: '1h', action: 'x' });
    assert.equal(statSync(file).mode & 0o777, 0o664);
  });

  it('a symlinked jobs file stays a symlink and its target is updated', posixOnly, () => {
    const target = join(dir, 'real.json');
    const link = join(dir, 'jobs.json');
    writeFileSync(target, '[]');
    symlinkSync('real.json', link);
    new Scheduler({ file: link }).add({ schedule: '1h', action: 'x' });
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.equal(JSON.parse(readFileSync(target, 'utf8')).length, 1);
  });

  it('a dangling symlink, even through a second link, creates the target and keeps the links', posixOnly, () => {
    mkdirSync(join(dir, 'data'));
    const link = join(dir, 'jobs.json');
    symlinkSync('middle.json', link);
    symlinkSync('data/real.json', join(dir, 'middle.json'));
    new Scheduler({ file: link }).add({ schedule: '1h', action: 'x' });
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.ok(lstatSync(join(dir, 'middle.json')).isSymbolicLink());
    assert.equal(JSON.parse(readFileSync(join(dir, 'data', 'real.json'), 'utf8')).length, 1);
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

  // A recurring job that is due now and cannot be rescheduled afterwards.
  const addUnschedulable = (sched) => {
    sched.add({ schedule: '1h', action: 'bad', type: 'recurring' });
    Object.assign(sched._jobs.at(-1), { schedule: 'banana', nextRun: past() });
  };

  it('a failed reschedule fails only that job and the tick loop continues', async (t) => {
    const file = join(dir, 'jobs.json');
    const errors = [];
    const sched = new Scheduler({ file, interval: 20, onError: (err, job) => errors.push([err, job]) });
    t.after(() => sched.stop());
    addUnschedulable(sched);
    sched.add({ schedule: '1h', action: 'ok', type: 'recurring' });
    sched._jobs[1].nextRun = past();

    const ran = [];
    sched.start((job) => { ran.push(job.action); });
    await waitFor(() => ran.length === 2);
    sched._jobs[1].nextRun = past();
    await waitFor(() => ran.length === 3);

    assert.deepEqual(ran, ['bad', 'ok', 'ok']);
    assert.equal(errors.length, 1);
    assert.match(errors[0][0].message, /Cannot parse schedule/);
    assert.equal(errors[0][1].action, 'bad');
    assert.deepEqual(sched.list().map(j => j.status), ['failed', 'active']);
    assert.equal(JSON.parse(readFileSync(file, 'utf8'))[0].status, 'failed');
  });

  it('warns once about a failed reschedule when there is no onError', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const sched = new Scheduler({ interval: 20 });
    t.after(() => sched.stop());
    addUnschedulable(sched);
    sched.start(() => {});
    await waitFor(() => warn.mock.callCount() > 0);
    await new Promise(r => setTimeout(r, 100));

    assert.equal(warn.mock.callCount(), 1);
    assert.match(warn.mock.calls[0].arguments[0], /Job 1 failed and will not run again/);
  });

  it('a failed save inside the tick goes to onError and the loop continues', async (t) => {
    const sub = mkdtempSync(join(dir, 'gone-'));
    const errors = [];
    const sched = new Scheduler({ file: join(sub, 'jobs.json'), interval: 20, onError: (err) => errors.push(err) });
    t.after(() => sched.stop());
    sched.add({ schedule: '0s', action: 'first' });
    sched.add({ schedule: '0s', action: 'second' });
    rmSync(sub, { recursive: true });

    const ran = [];
    sched.start((job) => { ran.push(job.action); });
    await waitFor(() => errors.length === 2);

    assert.deepEqual(ran, ['first', 'second']);
    assert.deepEqual(errors.map(e => e.code), ['ENOENT', 'ENOENT']);
    assert.deepEqual(sched.list().map(j => j.status), ['done', 'done']);
  });

  it('warns about a failed save when there is no onError', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const sub = mkdtempSync(join(dir, 'gone-'));
    const sched = new Scheduler({ file: join(sub, 'jobs.json'), interval: 20 });
    t.after(() => sched.stop());
    sched.add({ schedule: '0s', action: 'x' });
    rmSync(sub, { recursive: true });
    sched.start(() => {});
    await waitFor(() => warn.mock.callCount() > 0);

    assert.match(warn.mock.calls[0].arguments[0], /Could not save the jobs file; job 1 may run again after a restart: .*ENOENT/);
    assert.equal(sched.list()[0].status, 'done');
  });

  it('a rejecting async onError does not escape the tick', async (t) => {
    let calls = 0;
    const sched = new Scheduler({ interval: 20, onError: async () => { calls++; throw new Error('onError broke'); } });
    t.after(() => sched.stop());
    sched.add({ schedule: '0s', action: 'x' });
    sched.start(() => { throw new Error('handler broke'); });
    await waitFor(() => calls === 1);
    // An unhandled rejection would fail this test once the event loop turns.
    await new Promise(r => setTimeout(r, 50));
  });

  it('a synchronously throwing onError does not escape the tick', async (t) => {
    let calls = 0;
    const sched = new Scheduler({ interval: 20, onError: () => { calls++; throw new Error('onError broke'); } });
    t.after(() => sched.stop());
    sched.add({ schedule: '0s', action: 'x' });
    sched.start(() => { throw new Error('handler broke'); });
    await waitFor(() => calls === 1);
    // A throw escaping the tick is an unhandled rejection, which fails this test once the event loop turns.
    await new Promise(r => setTimeout(r, 50));
  });

  it('warns about a failed reschedule when onError is not a function', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const sched = new Scheduler({ interval: 20, onError: /** @type {any} */ ('x') });
    t.after(() => sched.stop());
    addUnschedulable(sched);
    sched.start(() => {});
    await waitFor(() => sched.list()[0].status === 'failed');

    assert.equal(warn.mock.callCount(), 1);
    assert.match(warn.mock.calls[0].arguments[0], /Job 1 failed and will not run again/);
  });

  // With the default 60s interval only the first tick runs inside waitFor's 5s.
  it('a due job added by a handler during a tick runs in that same tick', async (t) => {
    const sched = new Scheduler();
    t.after(() => sched.stop());
    sched.add({ schedule: '0s', action: 'first' });

    const ran = [];
    sched.start((job) => {
      ran.push(job.action);
      if (job.action !== 'first') return;
      sched.add({ schedule: '1h', action: 'added' });
      // Due relative to the tick's own start time, whatever the clock does.
      sched._jobs.at(-1).nextRun = past();
    });
    await waitFor(() => ran.length === 2);

    assert.deepEqual(ran, ['first', 'added']);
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
