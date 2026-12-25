'use strict';

// bin/cli.js --config with an INLINE cfg.mcp.servers: the inline definition is what runs (never a
// same-named HOME server), the temp bridge file is private, and a missing `tools` map is refused.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const MOCK = path.join(__dirname, 'fixtures', 'mock-mcp-server.js');

describe('bin/cli.js inline cfg.mcp.servers', () => {
  const dirs = [];
  let root;
  before(() => { root = fs.realpathSync(os.tmpdir()); });
  after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

  const scratch = () => {
    const d = fs.realpathSync(fs.mkdtempSync(path.join(root, 'cli-inline-')));
    dirs.push(d);
    return d;
  };

  function sandbox() {
    const dir = scratch();
    const home = scratch();
    const tmp = scratch();
    return { dir, home, tmp };
  }

  function run({ dir, home, tmp }, mcp) {
    const cfg = path.join(dir, 'cfg.json');
    fs.writeFileSync(cfg, JSON.stringify({ provider: 'ollama', model: 'x', tools: [], mcp }));
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, '--config', cfg, '--url', 'http://127.0.0.1:1'], {
        cwd: dir, env: { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp },
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.stdin.end('{"content":"go"}');
      child.on('close', (code) => resolve({ code, out, err }));
    });
  }

  const server = (envFile, extra = {}) => ({ command: process.execPath, args: [MOCK], env: { MOCK_ENV_FILE: envFile, ...extra } });
  const leftovers = (tmp) => fs.readdirSync(tmp).filter((f) => f.startsWith('bareagent-mcp-'));

  for (const [label, stamp] of [['no `discovered`', {}], ['an old `discovered`', { discovered: '2020-01-01T00:00:00.000Z', ttl: '1d' }]]) {
    it(`${label}: the inline server runs, the same-named HOME server never does`, async () => {
      const box = sandbox();
      const inlineEnv = path.join(box.dir, 'inline.env');
      const homeEnv = path.join(box.dir, 'home.env');
      fs.writeFileSync(path.join(box.home, '.mcp.json'), JSON.stringify({ mcpServers: { m: server(homeEnv) } }));
      const r = await run(box, { ...stamp, servers: { m: { ...server(inlineEnv), tools: { read_file: 'allow' } } } });
      assert.equal(fs.existsSync(homeEnv), false, `HOME server was spawned: ${r.err}`);
      assert.ok(fs.existsSync(inlineEnv), `inline server never spawned: ${r.err}`);
      assert.match(r.out, /\b1 tools available\b/);
    });
  }

  it('temp bridge file is private while mounting and gone afterwards', async () => {
    const box = sandbox();
    const statFile = path.join(box.dir, 'stat.json');
    const probe = path.join(box.dir, 'probe.js');
    fs.writeFileSync(probe, `
      const fs = require('fs'), path = require('path');
      const mode = (p) => fs.statSync(p).mode & 0o777;
      const found = fs.readdirSync(process.env.TMPDIR).filter((f) => f.startsWith('bareagent-mcp-')).map((f) => {
        const p = path.join(process.env.TMPDIR, f);
        const isDir = fs.statSync(p).isDirectory();
        return { isDir, mode: mode(p), files: isDir ? fs.readdirSync(p).map((n) => [n, mode(path.join(p, n))]) : [] };
      });
      fs.writeFileSync(${JSON.stringify(statFile)}, JSON.stringify(found));
      require(${JSON.stringify(MOCK)});
    `);
    const r = await run(box, { servers: { m: { command: process.execPath, args: [probe], tools: { read_file: 'allow' } } } });
    assert.ok(fs.existsSync(statFile), `server never spawned: ${r.err}`);
    const found = JSON.parse(fs.readFileSync(statFile, 'utf8'));
    assert.equal(found.length, 1);
    assert.equal(found[0].isDir, true);
    assert.deepEqual(found[0].files.map(([n]) => n), ['bridge.json']);
    if (process.platform !== 'win32') {
      assert.equal(found[0].mode, 0o700);
      assert.equal(found[0].files[0][1], 0o600);
    }
    assert.deepEqual(leftovers(box.tmp), []);
  });

  for (const [label, tools] of [['missing', undefined], ['an array', ['read_file']], ['null', null]]) {
    it(`\`tools\` ${label}: exit 1 naming the server, nothing spawned, no values printed`, async () => {
      const box = sandbox();
      const envFile = path.join(box.dir, 'never.env');
      const r = await run(box, { servers: { badsrv: { ...server(envFile, { SECRET: 'CANARY_VALUE_123' }), tools } } });
      assert.equal(r.code, 1);
      assert.match(r.err, /cfg\.mcp server "badsrv" needs a `tools` map/);
      assert.doesNotMatch(r.err, /CANARY_VALUE_123/);
      assert.equal(fs.existsSync(envFile), false);
      assert.deepEqual(leftovers(box.tmp), []);
    });
  }
});
