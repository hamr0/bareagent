'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { createShellTools } = require('../tools/shell');
const { ValidationError } = require('../src/errors');

let root;
let n = 0;
before(() => { root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'decode-')); });
after(() => fs.rmSync(root, { recursive: true, force: true }));

const tools = (opts) => Object.fromEntries(createShellTools(opts).tools.map((t) => [t.name, t]));
const seed = (bytes) => {
  const p = path.join(root, `f${n++}.txt`);
  fs.writeFileSync(p, bytes);
  return p;
};
const CAFE_1252 = Buffer.from([0x43, 0x61, 0x66, 0xE9]);
const MODE = { decode: 'utf8-else-1252' };

describe('decode: shell_read', () => {
  it('default mode reads a 1252 file with U+FFFD exactly as before', async () => {
    const p = seed(CAFE_1252);
    assert.equal(await tools().shell_read.execute({ path: p }), 'Caf�');
    assert.equal(await tools({ decode: 'utf8' }).shell_read.execute({ path: p }), 'Caf�');
  });

  it('1252 "Café" reads as Café; UTF-8 Café, ASCII and a UTF-8 BOM are unchanged', async () => {
    const t = tools(MODE);
    assert.equal(await t.shell_read.execute({ path: seed(CAFE_1252) }), 'Café');
    assert.equal(await t.shell_read.execute({ path: seed(Buffer.from('Café', 'utf8')) }), 'Café');
    assert.equal(await t.shell_read.execute({ path: seed('plain ascii') }), 'plain ascii');
    assert.equal(await t.shell_read.execute({ path: seed(Buffer.from([0xEF, 0xBB, 0xBF, 0x41])) }), '﻿A');
  });

  it('bytes 80-9F decode to the WHATWG windows-1252 table', async () => {
    const bytes = Buffer.from(Array.from({ length: 32 }, (_, i) => 0x80 + i));
    const got = await tools(MODE).shell_read.execute({ path: seed(bytes) });
    const want = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008DŽ\u008F'
      + '\u0090‘’“”•–—˜™š›œ\u009DžŸ';
    assert.equal(got, want);
    let ref = null;
    try { ref = new TextDecoder('windows-1252').decode(bytes); } catch { /* no full ICU: the literal above is the check */ }
    if (ref !== null) assert.equal(got, ref);
  });

  it('a cap landing mid-letter keeps UTF-8 (no half letter, no 1252 junk); message bytes unchanged', async () => {
    const p = seed(Buffer.from('abcé', 'utf8')); // 61 62 63 C3 A9
    assert.equal(await tools(MODE).shell_read.execute({ path: p, maxBytes: 4 }), 'abc\n\n[truncated: 1 more bytes not shown]');
    const q = seed(Buffer.from('a€', 'utf8')); // 61 E2 82 AC: cut after 1 and after 2 bytes of the letter
    assert.equal(await tools(MODE).shell_read.execute({ path: q, maxBytes: 2 }), 'a\n\n[truncated: 2 more bytes not shown]');
    assert.equal(await tools(MODE).shell_read.execute({ path: q, maxBytes: 3 }), 'a\n\n[truncated: 1 more bytes not shown]');
    // default mode keeps today's trailing U+FFFD
    assert.equal(await tools().shell_read.execute({ path: p, maxBytes: 4 }), 'abc�\n\n[truncated: 1 more bytes not shown]');
  });

  it('a cut with invalid UTF-8 earlier decodes the whole cut buffer as 1252', async () => {
    const p = seed(Buffer.from([0xE9, 0x41, 0xC3, 0xA9, 0x41])); // invalid E9 41, then é
    assert.equal(await tools(MODE).shell_read.execute({ path: p, maxBytes: 3 }), 'éAÃ\n\n[truncated: 2 more bytes not shown]');
  });

  it('EF BB BF followed by invalid UTF-8 decodes the whole buffer as 1252', async () => {
    const p = seed(Buffer.from([0xEF, 0xBB, 0xBF, 0x41, 0xE9]));
    assert.equal(await tools(MODE).shell_read.execute({ path: p }), 'ï»¿Aé');
  });

  it('a 1252 letter at the cut is kept, not trimmed as a UTF-8 lead', async () => {
    const t = tools(MODE);
    const a = seed(Buffer.from([0x43, 0x61, 0x66, 0xE9, 0x20, 0x6D, 0x6F, 0x72, 0x65]));
    assert.equal(await t.shell_read.execute({ path: a, maxBytes: 4 }), 'Café\n\n[truncated: 5 more bytes not shown]');
    const b = seed(Buffer.from([0x78, 0xE9, 0x41, 0x41]));
    assert.equal(await t.shell_read.execute({ path: b, maxBytes: 2 }), 'xé\n\n[truncated: 2 more bytes not shown]');
  });

  it('a cut exactly on a valid multibyte boundary keeps the whole letter', async () => {
    const p = seed(Buffer.from('abcéZZ', 'utf8')); // 61 62 63 C3 A9 5A 5A
    assert.equal(await tools(MODE).shell_read.execute({ path: p, maxBytes: 5 }), 'abcé\n\n[truncated: 2 more bytes not shown]');
  });

  it('size-unknown (hitLimit) path: 1252 letter kept, UTF-8 half letter dropped, read stays bounded', { skip: process.platform !== 'linux' }, async () => {
    const { spawn } = require('node:child_process');
    // /proc/<pid>/comm reports size 0 but has content we control: a shell renames itself, then waits.
    const comm = async (octal) => {
      const child = spawn('sh', ['-c', `printf '${octal}' > /proc/$$/comm; echo ok; read x`], { stdio: ['pipe', 'pipe', 'ignore'] });
      await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); });
      return { f: `/proc/${child.pid}/comm`, child };
    };
    const t = tools(MODE);
    const a = await comm('Caf\\351 more');
    const b = await comm('abc\\303\\251ZZ');
    try {
      assert.equal(fs.statSync(a.f).size, 0);
      assert.equal(await t.shell_read.execute({ path: a.f, maxBytes: 4 }), 'Café\n\n[truncated at 4 bytes: file size unknown]');
      assert.equal(await t.shell_read.execute({ path: b.f, maxBytes: 4 }), 'abc\n\n[truncated at 4 bytes: file size unknown]');
    } finally {
      a.child.kill('SIGKILL');
      b.child.kill('SIGKILL');
    }
    // unbounded source: must return promptly with cap NULs
    assert.equal(await t.shell_read.execute({ path: '/dev/zero', maxBytes: 8 }), '\0'.repeat(8) + '\n\n[truncated at 8 bytes: file size unknown]');
  });

  it('REGRESSION: a size-unknown read never reads past cap+1 bytes (no extra peek read)', { skip: process.platform !== 'linux' }, async (t) => {
    // On some sources a further read blocks or fails, so count what is asked of the handle.
    const fsp = require('node:fs/promises');
    const realOpen = fsp.open;
    const reads = [];
    t.mock.method(fsp, 'open', async (...args) => {
      const fh = await realOpen(...args);
      const read = fh.read.bind(fh);
      fh.read = (...r) => { reads.push(r[2]); return read(...r); };
      return fh;
    });
    const out = await tools(MODE).shell_read.execute({ path: '/dev/zero', maxBytes: 4 });
    assert.equal(out, '\0\0\0\0\n\n[truncated at 4 bytes: file size unknown]');
    assert.deepEqual(reads, [5]);
  });

  it('operator-set decode is not flipped back by a model-supplied decode:"utf8"', async () => {
    const p = seed(CAFE_1252);
    assert.equal(await tools(MODE).shell_read.execute({ path: p, decode: 'utf8' }), 'Café');
  });

  it('a model-supplied decode arg is ignored', async () => {
    const p = seed(CAFE_1252);
    assert.equal(await tools().shell_read.execute({ path: p, decode: 'utf8-else-1252' }), 'Caf�');
  });
});

describe('decode: shell_grep', () => {
  it('finds Café in a 1252 file with the mode on, not in default mode', async () => {
    const dir = fs.mkdtempSync(path.join(root, 'g-'));
    fs.writeFileSync(path.join(dir, 'a.txt'), Buffer.concat([CAFE_1252, Buffer.from('\n')]));
    const on = await tools(MODE).shell_grep.execute({ pattern: 'Café', path: dir });
    assert.equal(on.hits.length, 1);
    assert.equal(on.hits[0].text, 'Café');
    const off = await tools().shell_grep.execute({ pattern: 'Café', path: dir });
    assert.equal(off.hits.length, 0);
  });

  it('a model-supplied decode arg never reaches the worker', async () => {
    const dir = fs.mkdtempSync(path.join(root, 'g-'));
    fs.writeFileSync(path.join(dir, 'a.txt'), CAFE_1252);
    const r = await tools().shell_grep.execute({ pattern: 'Café', path: dir, decode: 'utf8-else-1252' });
    assert.equal(r.hits.length, 0);
  });
});

describe('decode: shell_edit', () => {
  it('edits a 1252 file in place and writes 1252 back (E9, not C3 A9); other bytes untouched', async () => {
    const p = seed(Buffer.concat([Buffer.from([0x78, 0x80, 0x0A]), CAFE_1252, Buffer.from(' y\n')]));
    const r = await tools(MODE).shell_edit.execute({ path: p, oldText: 'Café y', newText: 'Café z €' });
    assert.match(r, /1 replacement/);
    assert.deepEqual(fs.readFileSync(p), Buffer.concat([Buffer.from([0x78, 0x80, 0x0A]), CAFE_1252, Buffer.from(' z '), Buffer.from([0x80, 0x0A])]));
  });

  it('a UTF-8 file stays UTF-8', async () => {
    const p = seed(Buffer.from('é a', 'utf8'));
    await tools(MODE).shell_edit.execute({ path: p, oldText: 'a', newText: '✓' });
    assert.equal(fs.readFileSync(p, 'utf8'), 'é ✓');
  });

  it('throws naming the code point for a char 1252 cannot hold; file byte-identical', async () => {
    const p = seed(CAFE_1252);
    const before = fs.readFileSync(p);
    await assert.rejects(
      tools(MODE).shell_edit.execute({ path: p, oldText: 'Café', newText: 'Café ✓' }),
      (e) => /U\+2713/.test(e.message) && !e.message.includes('✓'),
    );
    assert.deepEqual(fs.readFileSync(p), before);
    assert.deepEqual(fs.readdirSync(root).filter((f) => f.endsWith('.tmp')), []);
  });

  it('the size cap counts the encoded length', async () => {
    const q = seed(Buffer.from([0x61, 0xE9, 0xE9, 0xE9, 0xE9])); // a + 4 é = 5 bytes (UTF-8 form of the result would be 10)
    await tools(MODE).shell_edit.execute({ path: q, oldText: 'a', newText: 'aé', maxBytes: 6 });
    assert.equal(fs.readFileSync(q).length, 6);
    await assert.rejects(tools(MODE).shell_edit.execute({ path: q, oldText: 'a', newText: 'aé', maxBytes: 6 }), /7 bytes, over the 6-byte cap/);
  });

  it('a model-supplied decode arg is ignored', async () => {
    const p = seed(CAFE_1252);
    const r = await tools().shell_edit.execute({ path: p, oldText: 'Café', newText: 'x', decode: 'utf8-else-1252' });
    assert.match(r, /not found/);
    assert.deepEqual(fs.readFileSync(p), CAFE_1252);
  });
});

describe('decode: shell_edit with operator-set mode', () => {
  it('a model-supplied decode:"utf8" does not flip an operator-set instance back', async () => {
    const p = seed(CAFE_1252);
    const r = await tools(MODE).shell_edit.execute({ path: p, oldText: 'Café', newText: 'Cafe', decode: 'utf8' });
    assert.match(r, /1 replacement/);
    assert.deepEqual(fs.readFileSync(p), Buffer.from('Cafe'));
  });
});

describe('decode: validation', () => {
  it('rejects anything but the two names, type only', () => {
    for (const bad of ['latin1', null, 5, () => 'utf8', {}, '']) {
      assert.throws(() => createShellTools({ decode: bad }), (e) => e instanceof ValidationError && !e.message.includes('latin1'));
    }
    createShellTools({ decode: 'utf8' });
    createShellTools({ decode: 'utf8-else-1252' });
    createShellTools({});
  });
});

// A Node built without ICU throws ERR_NO_ICU for a fatal TextDecoder. Simulated in a child process:
// `breakIcu()` patches the global, before or after the library is loaded.
describe('decode: Node built without ICU', () => {
  const PRELUDE = `
    const Real = globalThis.TextDecoder;
    const breakIcu = () => {
      globalThis.TextDecoder = class extends Real {
        constructor(label, opts) {
          if (opts && opts.fatal) throw Object.assign(new TypeError('"fatal" option is not supported without ICU'), { code: 'ERR_NO_ICU' });
          super(label, opts);
        }
      };
    };
  `;
  const run = (body, file) => {
    const script = `${PRELUDE}(async () => { ${body} })().catch((e) => { console.error(e); process.exit(1); });`;
    const r = spawnSync(process.execPath, ['-e', script, file], { cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };

  it('both entry points load and a default-mode shell_read works', () => {
    const out = run(`
      breakIcu();
      require('bare-agent');
      const { createShellTools } = require('bare-agent/tools');
      const read = createShellTools().tools.find((t) => t.name === 'shell_read');
      process.stdout.write(await read.execute({ path: process.argv[1] }));
    `, seed('plain text'));
    assert.equal(out, 'plain text');
  });

  it('decode utf8-else-1252 fails at createShellTools with the original error', () => {
    const out = run(`
      breakIcu();
      const { createShellTools } = require('bare-agent/tools');
      try { createShellTools({ decode: 'utf8-else-1252' }); process.stdout.write('no error'); }
      catch (e) { process.stdout.write(String(e.code)); }
    `, seed(CAFE_1252));
    assert.equal(out, 'ERR_NO_ICU');
  });

  it('a cut-off read never takes a decoder failure to mean windows-1252', () => {
    const out = run(`
      const { createShellTools } = require('bare-agent/tools');
      const read = createShellTools({ decode: 'utf8-else-1252' }).tools.find((t) => t.name === 'shell_read');
      breakIcu();
      try { process.stdout.write(await read.execute({ path: process.argv[1], maxBytes: 4 })); }
      catch (e) { process.stdout.write(String(e.code)); }
    `, seed(Buffer.concat([CAFE_1252, Buffer.from(' more')])));
    assert.equal(out, 'ERR_NO_ICU');
  });

  it('a whole-file decode never takes a decoder failure to mean windows-1252', () => {
    // _grepCore skips createShellTools, so this reaches decodeBytes with no decoder built yet.
    const out = run(`
      breakIcu();
      const { _grepCore } = require('./tools/shell');
      const found = await _grepCore({ pattern: 'Caf', path: process.argv[1], decode: 'utf8-else-1252' }).catch((e) => String(e.code));
      process.stdout.write(JSON.stringify(found));
    `, seed(CAFE_1252));
    assert.ok(!out.includes('Café'), out);
  });
});
