'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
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
    const { execFileSync } = require('node:child_process');
    const fifo = (bytes) => {
      const f = path.join(root, `fifo${n++}`);
      execFileSync('mkfifo', [f]);
      const w = fs.openSync(f, 'r+'); // keeps a writer open so the read side never blocks
      fs.writeSync(w, bytes);
      return { f, w };
    };
    const t = tools(MODE);
    const a = fifo(Buffer.from([0x43, 0x61, 0x66, 0xE9, 0x20, 0x6D, 0x6F, 0x72, 0x65]));
    assert.equal(await t.shell_read.execute({ path: a.f, maxBytes: 4 }), 'Café\n\n[truncated at 4 bytes: file size unknown]');
    fs.closeSync(a.w);
    const b = fifo(Buffer.from('abcéZZ', 'utf8'));
    assert.equal(await t.shell_read.execute({ path: b.f, maxBytes: 4 }), 'abc\n\n[truncated at 4 bytes: file size unknown]');
    fs.closeSync(b.w);
    // unbounded source: must return promptly with cap NULs
    assert.equal(await t.shell_read.execute({ path: '/dev/zero', maxBytes: 8 }), '\0'.repeat(8) + '\n\n[truncated at 8 bytes: file size unknown]');
  });

  it('REGRESSION: FIFO with exactly cap+1 bytes and its writer still open returns promptly (no extra read past the cap)', { skip: process.platform !== 'linux' }, async () => {
    const { execFileSync, spawn } = require('node:child_process');
    const f = path.join(root, `fifo${n++}`);
    execFileSync('mkfifo', [f]);
    // Child writer: writes cap+1 = 5 bytes, then keeps the FIFO open (sleeps) so the reader never sees EOF.
    const writer = spawn(process.execPath, ['-e',
      `const fs=require('fs');const w=fs.openSync(process.argv[1],'w');fs.writeSync(w,Buffer.from('abcde'));setTimeout(()=>{},60000)`, f],
      { stdio: 'ignore' });
    try {
      // The read runs in a CHILD process so a hang fails the test (deadline) and the blocked threadpool
      // read dies with the child instead of keeping this process alive.
      const reader = spawn(process.execPath, ['-e',
        `const {createShellTools}=require(${JSON.stringify(require.resolve('../tools/shell'))});
         const t=createShellTools({decode:'utf8-else-1252'}).tools.find(x=>x.name==='shell_read');
         t.execute({path:process.argv[1],maxBytes:4}).then(r=>{process.stdout.write(r);process.exit(0)})`, f],
        { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      reader.stdout.on('data', (d) => { out += d; });
      const code = await new Promise((resolve) => {
        const timer = setTimeout(() => { reader.kill('SIGKILL'); resolve('timeout'); }, 10000);
        reader.on('exit', (c) => { clearTimeout(timer); resolve(c); });
      });
      assert.equal(code, 0, 'decode-mode read of a cap+1-byte FIFO hung');
      assert.equal(out, 'abcd\n\n[truncated at 4 bytes: file size unknown]');
    } finally {
      writer.kill('SIGKILL');
    }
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
