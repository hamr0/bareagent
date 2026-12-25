'use strict';

// wireGate + gate.explain: LOUD unset-area handling (filterTools warns once, canRead throws a ToolError),
// byte-identical fallback to allows() without explain. Real-Gate tests run on the devDependency floor (bareguard >=0.42.0 ships explain).

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Gate } = require('bareguard');
const { wireGate } = require('../src/bareguard-adapter');
const { createShellTools } = require('../tools/shell');
const { ToolError, HaltError } = require('../src/errors');

const HAS_EXPLAIN = typeof Gate.prototype.explain === 'function';
const SKIP = HAS_EXPLAIN ? false : 'needs bareguard with gate.explain';

let root;
let warns;
let origWarn;
beforeEach(() => { warns = []; origWarn = console.warn; console.warn = (...a) => warns.push(a.join(' ')); });
afterEach(() => { console.warn = origWarn; });

before(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'explain-')));
  const put = (p, s) => {
    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    fs.writeFileSync(path.join(root, p), s + '\n');
  };
  put('src/a.js', 'MARKER_SRC');
  put('top.txt', 'MARKER_TOP');
  put('.secret/s.txt', 'MARKER_SECRET');
});
after(() => fs.rmSync(root, { recursive: true, force: true }));
const auditDirs = [];
after(() => { for (const d of auditDirs) fs.rmSync(d, { recursive: true, force: true }); });
const auditDir = () => {
  const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'explain-audit-'));
  auditDirs.push(d);
  return d;
};

const mkGate = async (extra = {}) => {
  const g = new Gate({
    fs: { readScope: [root], writeScope: [], deny: [path.join(root, '.secret')] },
    audit: { path: path.join(auditDir(), 'a.jsonl') },
    humanChannel: async () => ({ decision: 'deny' }),
    ...extra,
  });
  await g.init();
  return g;
};
const toolsNamed = (...n) => n.map((name) => ({ name, description: name, parameters: {}, execute: async () => 'x' }));
const grepWith = (canRead) => createShellTools({ canRead }).tools.find((t) => t.name === 'shell_grep');
const rel = (r) => r.hits.map((h) => path.relative(root, h.file)).sort();

describe('wireGate + gate.explain, real Gate', () => {
  it('NO-NEW-FRICTION: tools.allowlist set => same results as allows(), zero warnings', { skip: SKIP }, async () => {
    const gate = await mkGate({ tools: { allowlist: ['shell_grep', 'shell_read'] } });
    const { filterTools, canRead } = wireGate(gate);
    const tools = toolsNamed('shell_grep', 'shell_read', 'shell_write', 'other');
    const viaAllows = [];
    for (const t of tools) if (await gate.allows({ type: t.name, tool: t.name })) viaAllows.push(t.name);
    const got = (await filterTools(tools)).map((t) => t.name);
    assert.deepEqual(got, viaAllows);
    assert.deepEqual(got, ['shell_grep', 'shell_read']);
    for (const p of [path.join(root, 'src/a.js'), path.join(root, 'top.txt'), path.join(root, '.secret/s.txt'), '/etc/passwd']) {
      assert.equal(await canRead(p, { isDir: false, tool: 'shell_grep' }),
        await gate.allows({ type: 'read', tool: 'shell_grep', path: p }), p);
    }
    const oldWiring = (p, { tool }) => gate.allows({ type: 'read', tool, path: p });
    const a = await grepWith(canRead).execute({ pattern: 'MARKER_', path: root });
    const b = await grepWith(oldWiring).execute({ pattern: 'MARKER_', path: root });
    assert.deepEqual(rel(a), rel(b));
    assert.deepEqual(rel(a), ['src/a.js', 'top.txt']);
    assert.deepEqual(warns, []);
  });

  it('LOUD: readScope but no tools.allowlist => filterTools hides + warns once across 2 calls; grep rejects naming the key', { skip: SKIP }, async () => {
    const gate = await mkGate();
    const { filterTools, canRead } = wireGate(gate);
    const tools = toolsNamed('a', 'b', 'c');
    assert.deepEqual(await filterTools(tools), []);
    assert.deepEqual(await filterTools(tools), []);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /tools\.allowlist is not set, so 3 tools are hidden/);
    await assert.rejects(
      grepWith(canRead).execute({ pattern: 'MARKER_', path: root }),
      (e) => e instanceof ToolError && /tools\.allowlist/.test(e.message) && !e.message.includes(root) &&
        e.context.bareguardUnset === true && e.context.unset.includes('tools.allowlist.unset'),
    );
  });

  it('LOUD: a bash shaped name warns naming bash.allow AND tools.allowlist; a fetch shaped name (no url in an identity probe) names tools.allowlist', { skip: SKIP }, async () => {
    const gb = await mkGate();
    await wireGate(gb).filterTools(toolsNamed('bash'));
    assert.equal(warns.length, 1);
    assert.match(warns[0], /bash\.allow/);
    assert.match(warns[0], /tools\.allowlist/);
    warns.length = 0;
    const gf = await mkGate();
    await wireGate(gf).filterTools(toolsNamed('fetch'));
    assert.equal(warns.length, 1);
    // Measured on bareguard 483da67: the {type:'fetch',tool:'fetch'} probe has no url, so explain gives
    // unset ['tools.allowlist.unset'] only; net.allowDomains.unset appears once a url is present.
    assert.match(warns[0], /tools\.allowlist/);
  });
});

describe('wireGate FALLBACK (no gate.explain)', () => {
  it('real Gate behind an explain-less facade (an older bareguard): same results, no warn, canRead false not throw', async () => {
    const real = await mkGate(); // no tools.allowlist: allows() is false on >=0.40
    // NOT `real.explain = undefined`: on a gate with explain, Gate#allows calls this.explain internally.
    const gate = { check: real.check.bind(real), record: real.record.bind(real), allows: real.allows.bind(real) };
    const { filterTools, canRead } = wireGate(gate);
    const tools = toolsNamed('a', 'b');
    const viaAllows = [];
    for (const t of tools) if (await gate.allows({ type: t.name, tool: t.name })) viaAllows.push(t.name);
    assert.deepEqual((await filterTools(tools)).map((t) => t.name), viaAllows);
    const p = path.join(root, 'top.txt');
    assert.equal(await canRead(p, { isDir: false, tool: 'shell_grep' }),
      await gate.allows({ type: 'read', tool: 'shell_grep', path: p }));
    assert.deepEqual(warns, []);
  });

  it('allows-only stub: hides denied, canRead returns the boolean, never warns', async () => {
    const gate = { check() {}, record() {}, allows: async (a) => (a.tool || a.type) === 'ok' };
    const { filterTools, canRead } = wireGate(gate);
    assert.deepEqual((await filterTools(toolsNamed('ok', 'no'))).map((t) => t.name), ['ok']);
    assert.equal(await canRead('/x', { tool: 'ok' }), true);
    assert.equal(await canRead('/x', { tool: 'no' }), false);
    assert.deepEqual(warns, []);
  });
});

describe('wireGate with a stub explain (always runs)', () => {
  const stub = (decide) => ({
    check() {}, record() {},
    allows: async () => { throw new Error('allows must not be used when explain exists'); },
    explain: async (a) => decide(a),
  });

  it('filterTools: uses explain, counts per key, warns once, returns only allowed', async () => {
    const gate = stub((a) => {
      const n = a.tool;
      if (n === 'ok') return { allowed: true, outcome: 'allow' };
      if (n === 'bash') return { allowed: false, outcome: 'ask', unset: ['bash.allow.unset', 'tools.allowlist.unset'] };
      if (n === 'denied') return { allowed: false, outcome: 'deny', rule: 'tools.denylist' };
      return { allowed: false, outcome: 'ask', unset: ['tools.allowlist.unset'] };
    });
    const { filterTools } = wireGate(gate);
    const tools = toolsNamed('ok', 'bash', 'denied', 'x', 'y');
    assert.deepEqual((await filterTools(tools)).map((t) => t.name), ['ok']);
    await filterTools(tools);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /tools\.allowlist is not set, so 3 tools are hidden; set tools\.allowlist/);
    assert.match(warns[0], /bash\.allow is not set, so 1 tool is hidden/);
  });

  it('filterTools: a plain deny (no unset) never warns; foreign unset names are ignored', async () => {
    const gate = stub(() => ({ allowed: false, outcome: 'deny', rule: 'tools.denylist', unset: ['../../etc/passwd'] }));
    await wireGate(gate).filterTools(toolsNamed('a'));
    assert.deepEqual(warns, []);
  });

  it('canRead: allowed true; unset throws ToolError naming keys only; plain deny false; HaltError propagates', async () => {
    const SECRET = '/very/secret/path';
    const gate = stub((a) => {
      if (a.tool === 'ok') return { allowed: true };
      if (a.tool === 'unset') return { allowed: false, unset: ['tools.allowlist.unset', 'bash.allow.unset'] };
      if (a.tool === 'halt') throw new HaltError('stop');
      return { allowed: false, rule: 'fs.deny' };
    });
    const { canRead } = wireGate(gate);
    assert.equal(await canRead(SECRET, { tool: 'ok' }), true);
    assert.equal(await canRead(SECRET, { tool: 'deny' }), false);
    await assert.rejects(canRead(SECRET, { tool: 'unset' }), (e) => {
      assert.ok(e instanceof ToolError);
      assert.match(e.message, /tools\.allowlist, bash\.allow/);
      assert.ok(!e.message.includes(SECRET));
      assert.deepEqual(e.context, { bareguardUnset: true, unset: ['tools.allowlist.unset', 'bash.allow.unset'] });
      return true;
    });
    await assert.rejects(canRead(SECRET, { tool: 'halt' }), HaltError);
  });
});

describe('shell_grep canRead throw handling', () => {
  const grep = (canRead) => grepWith(canRead).execute({ pattern: 'MARKER_', path: root });

  it('plain Error stays type-only', async () => {
    await assert.rejects(grep(() => { throw new Error('SECRET-DETAIL'); }), (e) =>
      /canRead threw for .* \(Error\)$/.test(e.message) && !e.message.includes('SECRET-DETAIL'));
  });

  it('ToolError without bareguardUnset stays type-only', async () => {
    await assert.rejects(grep(() => { throw new ToolError('SECRET-DETAIL', { context: { other: true } }); }), (e) =>
      /\(ToolError\)$/.test(e.message) && !e.message.includes('SECRET-DETAIL'));
  });

  it('ToolError with context.bareguardUnset passes through unchanged', async () => {
    const err = new ToolError('tools.allowlist is not set', { context: { bareguardUnset: true, unset: ['tools.allowlist.unset'] } });
    await assert.rejects(grep(async () => { throw err; }), (e) => e === err);
  });

  it('HaltError still propagates', async () => {
    await assert.rejects(grep(() => { throw new HaltError('h'); }), HaltError);
  });
});
