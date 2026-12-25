'use strict';

// createMCPBridge({ config }): in-memory server definitions. No discovery, no `.mcp-bridge.json`
// read or written; bad shapes and conflicting options are refused without echoing values.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { createMCPBridge } = require('../src/mcp-bridge');
const { liteCtxMcpBridgeConfig } = require('../tools/litectx-mcp');
const { ValidationError } = require('../src/errors');

const MOCK = require.resolve('./fixtures/mock-mcp-server.js');
const FAKE = require.resolve('./fixtures/fake-litectx-mcp.js');
const BRIDGE = require.resolve('../src/mcp-bridge');

// A call that should be refused but resolves is closed, so a broken guard fails instead of hanging.
const refused = (opts) => createMCPBridge(opts).then((b) => b.close());

describe('createMCPBridge({ config })', () => {
  let dir;
  before(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-config-'))); });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('connects only the config servers, fills `denied`, reads and writes no bridge file', () => {
    const home = path.join(dir, 'home');
    const cwd = path.join(dir, 'cwd');
    fs.mkdirSync(home);
    fs.mkdirSync(cwd);
    const homePid = path.join(dir, 'home.pid');
    fs.writeFileSync(path.join(home, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: process.execPath, args: [MOCK], env: { MOCK_PID_FILE: homePid } } } }));
    // A cwd bridge file that must be neither read nor rewritten.
    const onDisk = JSON.stringify({ servers: { disk: { command: process.execPath, args: [MOCK], tools: { read_file: 'allow' } } } });
    const config = {
      discovered: '2020-01-01T00:00:00.000Z',
      ttl: '1s',
      servers: { m: { command: process.execPath, args: [MOCK], tools: { read_file: 'allow', write_file: 'deny' } } },
    };
    // The bridge logs to stdout and stderr, so the child reports through a file.
    const result = path.join(dir, 'result.json');
    const script = `
      const { createMCPBridge } = require(${JSON.stringify(BRIDGE)});
      createMCPBridge({ config: ${JSON.stringify(config)}, timeout: 8000 }).then(async (b) => {
        await b.close();
        require('fs').writeFileSync(${JSON.stringify(result)}, JSON.stringify({ servers: b.servers, tools: b.tools.map((t) => t.name), denied: b.denied.map((d) => d.tool), errors: b.errors }));
      });
    `;
    const run = () => spawnSync(process.execPath, ['-e', script], { cwd, env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8', timeout: 30000 });
    const check = (r) => {
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(fs.readFileSync(result, 'utf8')), { servers: ['m'], tools: ['m_read_file'], denied: ['write_file'], errors: [] });
      fs.rmSync(result);
    };

    check(run());
    assert.deepEqual(fs.readdirSync(cwd), [], 'no .mcp-bridge.json created');
    fs.writeFileSync(path.join(cwd, '.mcp-bridge.json'), onDisk);
    check(run());
    assert.equal(fs.readFileSync(path.join(cwd, '.mcp-bridge.json'), 'utf8'), onDisk);
    assert.equal(fs.existsSync(homePid), false, 'HOME server never spawned');
  });

  it('takes liteCtxMcpBridgeConfig output as is, and a bare { servers }', async () => {
    const cfg = liteCtxMcpBridgeConfig({ root: path.join(dir, 'db'), command: process.execPath });
    cfg.servers.litectx.args = [FAKE, ...cfg.servers.litectx.args];
    for (const config of [cfg, { servers: cfg.servers }]) {
      const bridge = await createMCPBridge({ config, timeout: 8000 });
      try {
        assert.deepEqual(bridge.tools.map((t) => t.name).sort(), ['litectx_get', 'litectx_impact', 'litectx_recall', 'litectx_recent']);
      } finally {
        await bridge.close();
      }
    }
  });

  for (const [option, value] of Object.entries({ allow: { m: ['read_file'] }, bridgePath: 'b.json', configPaths: [], refresh: false, includeProjectConfig: false })) {
    it(`throws when combined with \`${option}\``, async () => {
      await assert.rejects(refused({ config: { servers: {} }, [option]: value }), (err) => {
        assert.ok(err instanceof ValidationError);
        assert.equal(err.message, `[MCP Bridge] \`config\` cannot be combined with \`${option}\``);
        return true;
      });
    });
  }

  const SECRET = 'CANARY_VALUE_123';
  const good = () => ({ command: process.execPath, args: [MOCK], tools: {} });
  for (const [label, make, message] of [
    ['config null', () => null, /config must be a plain object \(got null\)/],
    ['config a string', () => SECRET, /config must be a plain object \(got string\)/],
    ['servers missing', () => ({ note: SECRET }), /config\.servers must be a plain object \(got undefined\)/],
    ['servers an array', () => ({ servers: [SECRET] }), /config\.servers must be a plain object \(got array\)/],
    ['a server a string', () => ({ servers: { ok: good(), x: SECRET } }), /config server "x" needs a `tools` map/],
    ['tools missing', () => ({ servers: { ok: good(), x: { command: SECRET } } }), /config server "x" needs a `tools` map/],
    ['tools an array', () => ({ servers: { ok: good(), x: { command: 'c', tools: [SECRET] } } }), /config server "x" needs a `tools` map/],
  ]) {
    it(`refuses ${label} before any spawn, echoing no value`, async () => {
      // Every spawn is vetted first, so "never vetted" means "never spawned"; refusing also keeps a
      // broken guard from leaving a child behind.
      const vetted = [];
      const confirmServer = (name) => { vetted.push(name); return false; };
      await assert.rejects(refused({ config: make(), confirmServer }), (err) => {
        assert.ok(err instanceof ValidationError);
        assert.match(err.message, message);
        assert.doesNotMatch(err.message, /CANARY/);
        return true;
      });
      assert.deepEqual(vetted, []);
    });
  }
});
