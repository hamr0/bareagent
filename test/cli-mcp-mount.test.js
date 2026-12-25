'use strict';

// bin/cli.js --config MCP mount, both forms (inline cfg.mcp.servers and cfg.mcp.bridgePath): the
// given definition is what runs (never a same-named HOME server), nothing is written to disk, a
// bridge file is left as it was, and bad input is refused without echoing its content.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const MOCK = path.join(__dirname, 'fixtures', 'mock-mcp-server.js');

describe('bin/cli.js cfg.mcp mount', () => {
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
  const homeServer = (box, envFile) =>
    fs.writeFileSync(path.join(box.home, '.mcp.json'), JSON.stringify({ mcpServers: { m: server(envFile) } }));
  const bridgeFile = (box, text) => {
    fs.writeFileSync(path.join(box.dir, 'bridge.json'), text);
    return { bridgePath: 'bridge.json' };
  };

  for (const [label, stamp] of [['no `discovered`', {}], ['an old `discovered`', { discovered: '2020-01-01T00:00:00.000Z', ttl: '1d' }]]) {
    it(`${label}: the inline server runs, the same-named HOME server never does`, async () => {
      const box = sandbox();
      const inlineEnv = path.join(box.dir, 'inline.env');
      const homeEnv = path.join(box.dir, 'home.env');
      homeServer(box, homeEnv);
      const r = await run(box, { ...stamp, servers: { m: { ...server(inlineEnv), tools: { read_file: 'allow' } } } });
      assert.equal(fs.existsSync(homeEnv), false, `HOME server was spawned: ${r.err}`);
      assert.ok(fs.existsSync(inlineEnv), `inline server never spawned: ${r.err}`);
      assert.match(r.out, /\b1 tools available\b/);
    });
  }

  it('expired bridgePath file: its server runs, the HOME one never does, the file is untouched', async () => {
    const box = sandbox();
    const fileEnv = path.join(box.dir, 'file.env');
    const homeEnv = path.join(box.dir, 'home.env');
    homeServer(box, homeEnv);
    const text = JSON.stringify({ discovered: '2020-01-01T00:00:00.000Z', ttl: '1d', servers: { m: { ...server(fileEnv), tools: { read_file: 'allow' } } } });
    const r = await run(box, bridgeFile(box, text));
    assert.equal(fs.existsSync(homeEnv), false, `HOME server was spawned: ${r.err}`);
    assert.ok(fs.existsSync(fileEnv), `file's server never spawned: ${r.err}`);
    assert.match(r.out, /\b1 tools available\b/);
    assert.equal(fs.readFileSync(path.join(box.dir, 'bridge.json'), 'utf8'), text);
  });

  for (const [label, text, message] of [
    ['missing', undefined, /cannot read .*bridge\.json \(ENOENT\)/],
    ['not valid JSON', '{"servers": CANARY_VALUE_123}', /bridge\.json is not valid JSON/],
    ['without servers', '{"note":"CANARY_VALUE_123"}', /bridge\.json has no `servers`/],
  ]) {
    it(`bridgePath file ${label}: exit 1, no file content echoed, HOME server not spawned`, async () => {
      const box = sandbox();
      const homeEnv = path.join(box.dir, 'home.env');
      homeServer(box, homeEnv);
      const mcp = text === undefined ? { bridgePath: 'bridge.json' } : bridgeFile(box, text);
      const r = await run(box, mcp);
      assert.equal(r.code, 1);
      assert.match(r.err, /failed to mount MCP \(cfg\.mcp\)/);
      assert.match(r.err, message);
      assert.doesNotMatch(r.out + r.err, /CANARY/);
      assert.equal(fs.existsSync(homeEnv), false);
      assert.equal(fs.existsSync(path.join(box.dir, 'bridge.json')), text !== undefined);
    });
  }

  for (const form of ['inline', 'bridgePath']) {
    it(`${form}: nothing of ours is in TMPDIR while the server is mounting`, async () => {
      const box = sandbox();
      const seen = path.join(box.dir, 'seen.json');
      const probe = path.join(box.dir, 'probe.js');
      fs.writeFileSync(probe, `
        require('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify(require('fs').readdirSync(process.env.TMPDIR)));
        require(${JSON.stringify(MOCK)});
      `);
      const servers = { m: { command: process.execPath, args: [probe], tools: { read_file: 'allow' } } };
      const r = await run(box, form === 'inline' ? { servers } : bridgeFile(box, JSON.stringify({ servers })));
      assert.ok(fs.existsSync(seen), `server never spawned: ${r.err}`);
      assert.deepEqual(JSON.parse(fs.readFileSync(seen, 'utf8')), []);
    });
  }

  for (const [label, tools] of [['missing', undefined], ['an array', ['read_file']], ['null', null]]) {
    it(`\`tools\` ${label}: exit 1 naming the server, nothing spawned, no values printed`, async () => {
      const box = sandbox();
      const envFile = path.join(box.dir, 'never.env');
      const r = await run(box, { servers: { badsrv: { ...server(envFile, { SECRET: 'CANARY_VALUE_123' }), tools } } });
      assert.equal(r.code, 1);
      assert.match(r.err, /config server "badsrv" needs a `tools` map/);
      assert.doesNotMatch(r.err, /CANARY_VALUE_123/);
      assert.equal(fs.existsSync(envFile), false);
    });
  }
});
