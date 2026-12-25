'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createShellTools } = require('../tools/shell');
const { HaltError, ValidationError } = require('../src/errors');
const { Gate } = require('bareguard');

let root;
const grepOf = (opts) => createShellTools(opts).tools.find((t) => t.name === 'shell_grep');
const run = async (opts, args = {}) => {
  const r = await grepOf(opts).execute({ pattern: 'MARKER_', path: root, ...args });
  return r;
};
const rel = (r) => r.hits.map((h) => path.relative(root, h.file)).sort();

before(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'canread-'));
  const put = (p, s) => {
    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    fs.writeFileSync(path.join(root, p), s + '\n');
  };
  put('src/a.js', 'MARKER_SRC');
  put('src/deep/b.js', 'MARKER_DEEP');
  put('top.txt', 'MARKER_TOP');
  put('.smoke/spine.jsonl', 'MARKER_SPINE');
  put('.smoke/sub/more.jsonl', 'MARKER_SUB');
  put('.litectx/x', 'MARKER_LITECTX');
  put('gate-audit.jsonl', 'MARKER_AUDIT');
});
after(() => fs.rmSync(root, { recursive: true, force: true }));
const auditDirs = [];
after(() => { for (const d of auditDirs) fs.rmSync(d, { recursive: true, force: true }); });

const denied = (p) => {
  const r = path.relative(root, p);
  return r === '.smoke' || r.startsWith('.smoke' + path.sep) || r === '.litectx' ||
    r.startsWith('.litectx' + path.sep) || r === 'gate-audit.jsonl';
};

describe('shell_grep canRead (F259)', () => {
  it('unset => unchanged: every marker returned', async () => {
    const r = await run({});
    assert.deepEqual(rel(r), [
      '.litectx/x', '.smoke/spine.jsonl', '.smoke/sub/more.jsonl', 'gate-audit.jsonl',
      'src/a.js', 'src/deep/b.js', 'top.txt',
    ]);
    assert.equal(r.fileCount, 7);
  });

  it('denied paths never appear in a root grep', async () => {
    const r = await run({ canRead: (p) => !denied(p) });
    assert.deepEqual(rel(r), ['src/a.js', 'src/deep/b.js', 'top.txt']);
    assert.equal(r.fileCount, 3);
  });

  it('works with a REAL bareguard gate.allows + fs.deny', async () => {
    const auditDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'canread-audit-'));
    auditDirs.push(auditDir);
    const gate = new Gate({
      // bareguard >=0.40: an unset tools.allowlist makes gate.allows() false for EVERY tool, so canRead
      // would prune the whole tree (see the "unset tools.allowlist" test below). canRead probes tool 'shell_grep'.
      tools: { allowlist: ['shell_grep'] },
      fs: {
        readScope: [root],
        writeScope: [],
        deny: [path.join(root, '.smoke'), path.join(root, '.litectx'), path.join(root, 'gate-audit.jsonl')],
      },
      budget: { maxCostUsd: 1 },
      limits: { maxTurns: 50 },
      audit: { path: path.join(auditDir, 'a.jsonl') },
      humanChannel: async () => ({ decision: 'terminate' }),
    });
    await gate.init();
    const canRead = (p, { tool }) => gate.allows({ type: 'read', tool, path: p });
    const r = await run({ canRead });
    assert.deepEqual(rel(r), ['src/a.js', 'src/deep/b.js', 'top.txt']);
    // negative control: without canRead the same gate-protected tree leaks
    assert.equal((await run({})).hits.length, 7);
  });

  // THE 0.40 TRAP (bareguard closed defaults): an unset tools.allowlist ASKS, gate.allows() is false
  // for it, so a canRead wired to gate.allows prunes EVERYTHING and the grep silently finds nothing.
  it('TRAP (bareguard >=0.40): gate.allows canRead with fs.readScope but NO tools.allowlist finds nothing; with tools.allowlist it works', async () => {
    const mk = async (extra) => {
      const g = new Gate({
        ...extra,
        fs: { readScope: [root], writeScope: [] },
        humanChannel: async () => ({ decision: 'deny' }),
      });
      await g.init();
      return (p, { tool }) => g.allows({ type: 'read', tool, path: p });
    };
    const closed = await run({ canRead: await mk({}) });
    assert.deepEqual(rel(closed), [], 'unset tools.allowlist silently empties the grep');
    const opened = await run({ canRead: await mk({ tools: { allowlist: ['shell_grep'] } }) });
    assert.equal(opened.hits.length, 7);
  });

  it('prunes: no call ever has a path inside a denied dir', async () => {
    const seen = [];
    await run({ canRead: (p, i) => { seen.push({ p, ...i }); return !denied(p); } });
    assert.ok(seen.some((c) => c.p === path.join(root, '.smoke') && c.isDir));
    for (const c of seen) {
      assert.ok(!c.p.startsWith(path.join(root, '.smoke') + path.sep), `visited ${c.p}`);
      assert.ok(!c.p.startsWith(path.join(root, '.litectx') + path.sep), `visited ${c.p}`);
    }
  });

  it('passes correct isDir/tool and never the root', async () => {
    const seen = [];
    await run({ canRead: (p, i) => { seen.push({ p, ...i }); return true; } });
    assert.ok(seen.every((c) => c.tool === 'shell_grep'));
    assert.ok(!seen.some((c) => c.p === root));
    assert.equal(seen.find((c) => c.p === path.join(root, 'src')).isDir, true);
    assert.equal(seen.find((c) => c.p === path.join(root, 'top.txt')).isDir, false);
  });

  it('file root is not passed to canRead', async () => {
    let calls = 0;
    const r = await run({ canRead: () => { calls++; return false; } }, { path: path.join(root, '.smoke/spine.jsonl') });
    assert.equal(calls, 0);
    assert.equal(r.hits.length, 1);
  });

  it('recursive:false only checks top-level files', async () => {
    const seen = [];
    const r = await run({ canRead: (p) => { seen.push(p); return true; } }, { recursive: false });
    assert.deepEqual(rel(r), ['gate-audit.jsonl', 'top.txt']);
    assert.ok(seen.every((p) => path.dirname(p) === root));
  });

  it('symlinked dir is still not followed', async () => {
    const outside = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'canread-out-'));
    fs.writeFileSync(path.join(outside, 'o.txt'), 'MARKER_OUTSIDE\n');
    fs.symlinkSync(outside, path.join(root, 'linkdir'));
    try {
      const seen = [];
      const r = await run({ canRead: (p) => { seen.push(p); return true; } });
      assert.ok(!r.hits.some((h) => h.text.includes('OUTSIDE')));
      assert.ok(!seen.some((p) => p.includes('linkdir')));
    } finally {
      fs.unlinkSync(path.join(root, 'linkdir'));
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('async canRead is awaited', async () => {
    const r = await run({ canRead: async (p) => { await new Promise((x) => setTimeout(x, 1)); return !denied(p); } });
    assert.equal(r.hits.length, 3);
  });

  it('throwing canRead rejects the grep (no silent allow/deny)', async () => {
    await assert.rejects(run({ canRead: () => { throw new Error('boom SECRET_VALUE'); } }),
      (e) => /shell_grep: canRead threw/.test(e.message) && !/SECRET_VALUE/.test(e.message));
  });

  for (const [label, val] of [['undefined', undefined], ['1', 1], ["'true'", 'true'], ['{}', {}], ['null', null], ['Promise<string>', Promise.resolve('yes')]]) {
    it(`non-boolean ${label} rejects, naming type only`, async () => {
      await assert.rejects(run({ canRead: () => val }),
        (e) => /shell_grep: canRead returned a non-boolean/.test(e.message) && !/yes|true/.test(e.message.replace('non-boolean', '')));
    });
  }

  it('HaltError propagates as HaltError', async () => {
    await assert.rejects(run({ canRead: () => { throw new HaltError('stop', { rule: 'budget' }); } }),
      (e) => e instanceof HaltError && e.rule === 'budget');
  });

  it('non-function canRead throws ValidationError at creation (type only)', () => {
    for (const bad of ['yes', 1, {}, null, true]) {
      assert.throws(() => createShellTools({ canRead: bad }), (e) => e instanceof ValidationError && !String(e.message).includes('yes'));
    }
  });

  describe('model-supplied `files` arg is ignored (sneak regression)', () => {
    let secret, outsideRoot;
    before(() => {
      outsideRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'canread-sneak-'));
      secret = path.join(outsideRoot, 'secret.txt');
      fs.writeFileSync(secret, 'SECRET_X\n');
    });
    after(() => fs.rmSync(outsideRoot, { recursive: true, force: true }));

    for (const [mode, opts] of [['canRead unset', {}], ['canRead set (denies everything: vetted list empty)', { canRead: async () => false }]]) {
      it(`file root, ${mode}`, async () => {
        const r = await grepOf(opts).execute({ pattern: 'SECRET_X', path: path.join(root, 'top.txt'), files: [secret] });
        assert.equal(r.hits.length, 0);
      });
      // canRead set: the vetted walk REPLACES any file list, so a dir root cannot see the arg either way —
      // that mode would stay green even under the files-from-args regression, so only the unset mode is pinned.
      if (!opts.canRead) it(`dir root, ${mode}`, async () => {
        const r = await grepOf(opts).execute({ pattern: 'SECRET_X', path: path.join(root, 'src'), files: [secret] });
        assert.equal(r.hits.length, 0);
      });
    }
  });
  describe('recursive truthiness matches between canRead and unset modes', () => {
    for (const rec of [undefined, true, false, 0, null]) {
      it(`recursive: ${String(rec)}`, async () => {
        const a = await run({}, { recursive: rec });
        const b = await run({ canRead: () => true }, { recursive: rec });
        assert.deepEqual(rel(b), rel(a));
        assert.equal(b.fileCount, a.fileCount);
      });
    }
  });

  describe('grep timeout bounds the whole call, canRead walk included', () => {
    let slowDir;
    before(() => {
      slowDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'canread-slow-'));
      for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(slowDir, `f${i}.txt`), 'MARKER_X\n');
    });
    after(() => fs.rmSync(slowDir, { recursive: true, force: true }));

    it('slow canRead (300ms/path, 10 files) + timeout:300 rejects near the budget', async () => {
      const t0 = Date.now();
      await assert.rejects(
        grepOf({ canRead: () => new Promise((r) => setTimeout(() => r(true), 300)) })
          .execute({ pattern: 'MARKER_X', path: slowDir, timeout: 300 }),
        (e) => /canRead walk exceeded 300ms time budget/.test(e.message) && !/backtracking/.test(e.message),
      );
      assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0}ms`);
    });

    it('HUNG canRead (never resolves) rejects and does not hang the process', async () => {
      const t0 = Date.now();
      await assert.rejects(
        grepOf({ canRead: () => new Promise(() => {}) }).execute({ pattern: 'MARKER_X', path: slowDir, timeout: 300 }),
        /canRead walk exceeded 300ms time budget/,
      );
      assert.ok(Date.now() - t0 < 1500);
    });

    it('worker-timeout message under canRead blames the shared budget, not just the regex', async () => {
      const one = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'canread-one-'));
      try {
        // Deterministic: the walk (~100ms) fits well inside the 1000ms budget, and the worker's search
        // is guaranteed to hang. `^(a|aa)+$` slips past the static nested-quantifier guard (no
        // unbounded quantifier inside the group) yet backtracks exponentially on 'aaa...ab'.
        fs.writeFileSync(path.join(one, 'a.txt'), 'a'.repeat(50) + 'b\n');
        const t0 = Date.now();
        await assert.rejects(
          grepOf({ canRead: () => new Promise((r) => setTimeout(() => r(true), 100)) })
            .execute({ pattern: '^(a|aa)+$', path: one, timeout: 1000 }),
          (e) => /shared with the canRead walk, which used \d+ms/.test(e.message) && /set by the operator \(grepTimeoutMs\)/.test(e.message) &&
            !/likely catastrophic backtracking/.test(e.message),
        );
        assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0}ms`);
      } finally { fs.rmSync(one, { recursive: true, force: true }); }
    });
  });

  describe('operator grepTimeoutMs: huge operator bound / model timeout never overflows the timer', () => {
    for (const [label, extra] of [['unset', {}], ['set', { canRead: () => new Promise((r) => setTimeout(() => r(true), 5)) }]]) {
      for (const timeout of [3_000_000_000, Infinity, undefined]) {
        it(`operator MAX, model timeout:${timeout} canRead ${label} succeeds`, async () => {
          const warnings = [];
          const onW = (w) => warnings.push(w.name);
          process.on('warning', onW);
          try {
            const r = await run({ ...extra, grepTimeoutMs: 2_147_483_647 }, { timeout });
            assert.ok(r.hits.length > 0);
            await new Promise((r2) => setTimeout(r2, 50));
          } finally { process.off('warning', onW); }
          assert.deepEqual(warnings.filter((n) => n === 'TimeoutOverflowWarning'), []);
        });
      }
    }
  });

  describe('grepTimeoutMs validation', () => {
    for (const bad of [0, -1, NaN, Infinity, '5000', 2_147_483_648, null, {}]) {
      it(`rejects ${typeof bad === 'object' ? JSON.stringify(bad) : String(bad)}`, () => {
        assert.throws(() => createShellTools({ grepTimeoutMs: bad }),
          (e) => e instanceof ValidationError && /grepTimeoutMs/.test(e.message) && !/5000/.test(e.message));
      });
    }
    it('accepts 1 and 2^31-1', () => {
      createShellTools({ grepTimeoutMs: 1 });
      createShellTools({ grepTimeoutMs: 2_147_483_647 });
    });
  });

  describe('operator grepTimeoutMs bounds the call; the model can only lower it', () => {
    let slowDir;
    before(() => {
      slowDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'canread-cap-'));
      fs.writeFileSync(path.join(slowDir, 'f.txt'), 'MARKER_X\n');
    });
    after(() => fs.rmSync(slowDir, { recursive: true, force: true }));
    it('operator 200ms + hung canRead + model timeout 600000 rejects near 200ms', async () => {
      const t0 = Date.now();
      await assert.rejects(
        grepOf({ grepTimeoutMs: 200, canRead: () => new Promise(() => {}) })
          .execute({ pattern: 'MARKER_X', path: slowDir, timeout: 600_000 }),
        /canRead walk exceeded 200ms time budget/,
      );
      assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0}ms`);
    });
    it('default operator bound is 5000ms: model timeout 600000 still rejects', { timeout: 20000 }, async () => {
      const t0 = Date.now();
      const outcome = await Promise.race([
        grepOf({ canRead: () => new Promise(() => {}) })
          .execute({ pattern: 'MARKER_X', path: slowDir, timeout: 600_000 })
          .then(() => 'resolved', (e) => (/exceeded 5000ms time budget/.test(e.message) ? 'rejected' : 'other: ' + e.message)),
        new Promise((r) => setTimeout(() => r('still-running'), 9000)),
      ]);
      assert.equal(outcome, 'rejected');
      assert.ok(Date.now() - t0 < 8000, `took ${Date.now() - t0}ms`);
    });
    it('operator bound higher than the old 5000 default is honored (model timeout unset): 700ms walk passes under a 4000ms bound', async () => {
      // Distinguishes "operator bound used" from a hardcoded 5000 cap only upward, so also pin the lower side:
      const slow = () => new Promise((r) => setTimeout(() => r(true), 700));
      const ok = await grepOf({ grepTimeoutMs: 4000, canRead: slow }).execute({ pattern: 'MARKER_X', path: slowDir });
      assert.ok(ok.hits.length > 0);
      // same walk, operator 300ms => fails (unset model timeout falls to the operator bound, not 5000)
      await assert.rejects(
        grepOf({ grepTimeoutMs: 300, canRead: slow }).execute({ pattern: 'MARKER_X', path: slowDir }),
        /exceeded 300ms time budget/,
      );
    });
    it('model timeout lowers below the operator bound', async () => {
      const t0 = Date.now();
      await assert.rejects(
        grepOf({ grepTimeoutMs: 60_000, canRead: () => new Promise(() => {}) })
          .execute({ pattern: 'MARKER_X', path: slowDir, timeout: 250 }),
        /exceeded 250ms time budget/,
      );
      assert.ok(Date.now() - t0 < 1500);
    });
    it('operator bound ABOVE 5000 is honored: a hung walk is not cut at 5000', { timeout: 20000 }, async () => {
      const outcome = await Promise.race([
        grepOf({ grepTimeoutMs: 12_000, canRead: () => new Promise(() => {}) })
          .execute({ pattern: 'MARKER_X', path: slowDir })
          .then(() => 'resolved', () => 'rejected'),
        new Promise((r) => setTimeout(() => r('still-running'), 6000)),
      ]);
      assert.equal(outcome, 'still-running');
    });
  });
});
