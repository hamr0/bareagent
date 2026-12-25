#!/usr/bin/env node
'use strict';

/**
 * bin/cli.js — bareagent subprocess entry point.
 *
 * Two modes (auto-detected by flag presence):
 *
 *   1. Stdio JSONL mode (no --config):
 *      Reads JSONL requests `{ method, params: { goal | messages } }` from stdin,
 *      runs Loop with no special tools, emits JSONL events on stdout. Used by
 *      contrib/ subprocess wrappers and ad-hoc invocations.
 *
 *   2. Config-driven agent mode (--config <path>):
 *      Loads a JSON specialist/orchestrator config, wires the configured tools
 *      and bareguard Gate, reads ONE input record from stdin, runs Loop, emits
 *      JSONL events on stdout, exits when loop:done fires. This is what the
 *      `spawn` tool uses to fork child agents (PRD §10.6).
 *
 *      Config schema (v0.9):
 *      {
 *        "systemPrompt":  "string",
 *        "provider":      "openai" | "anthropic" | "ollama",
 *        "model":         "gpt-4o-mini" (etc),
 *        "tools":         ["shell_read", "shell_grep", "spawn", "defer", ...],
 *        "gate":          { ...bareguard config; humanChannel headless-defaults to deny },
 *        "ungoverned":    false  // omit/false ⇒ a config with no `gate` is refused;
 *                                // set true to explicitly run without governance (not recommended)
 *      }
 */

const { createInterface } = require('node:readline');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Loop } = require('../src/loop');
const { Stream } = require('../src/stream');
const { JsonlTransport } = require('../src/transport-jsonl');

/** @typedef {import('../types').Provider} Provider */
/** @typedef {import('../types').ToolDef} ToolDef */
/** @typedef {import('../types').Ctx} Ctx */

const args = process.argv.slice(2);
/** @param {string} name */
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const configPath = flag('config');

if (configPath) {
  runConfigMode(configPath).catch((/** @type {any} */ err) => {
    process.stdout.write(JSON.stringify({ type: 'loop:error', data: { source: 'cli', error: err.message } }) + '\n');
    process.exit(1);
  });
} else {
  runStdioMode();
}

// ─── Mode 2: config-driven ────────────────────────────────────────────────

/** @param {string} cfgPath */
async function runConfigMode(cfgPath) {
  const cfg = readConfig(cfgPath);
  const stream = new Stream({ transport: new JsonlTransport() });

  // Provider
  const provider = createProvider(cfg.provider || 'openai', cfg.model, { command: cfg.command, args: cfg.args });

  // Tools — registry resolved by name from a curated set of built-ins.
  const tools = await resolveTools(cfg.tools || [], { stream });

  // Optional MCP mount (RT-4) — a child config can mount MCP servers (e.g. litectx-mcp, read-only on
  // its own db) via `cfg.mcp`. Accepts an inline bridge config (`{ servers }`, as built by
  // `liteCtxMcpBridgeConfig`; its `ttl`/`discovered` are ignored) or `{ bridgePath }` pointing at one (confined to the config directory,
  // same rule as gate.humanChannel). Mounted tools join the set BEFORE gating, so they traverse the
  // same policy as native tools. `cfg.mcp.passEnv` (string[], optional) restricts which parent env
  // vars reach the MCP servers (F109); `cfg.mcp.cwd` (absolute dir) sets the servers' start folder; invalid ⇒ the mount-failure exit below. The server `command` runs unsandboxed — same trust as `cfg.tools`.
  /** @type {{ tools: ToolDef[], close: Function } | null} */
  let mcpBridge = null;
  if (cfg.mcp) {
    const { createMCPBridge } = require('../src/mcp-bridge');
    const os = require('node:os');
    const cfgDir = path.resolve(path.dirname(cfgPath));
    let bridgePath;
    let tmpDir = null;
    if (cfg.mcp && typeof cfg.mcp === 'object' && cfg.mcp.servers) {
      for (const [name, def] of Object.entries(cfg.mcp.servers)) {
        const map = def && typeof def === 'object' ? /** @type {any} */ (def).tools : undefined;
        if (!map || typeof map !== 'object' || Array.isArray(map)) {
          process.stderr.write(`[cli] cfg.mcp server "${name}" needs a \`tools\` map, e.g. {"tool_name":"allow"}\n`);
          process.exit(1);
        }
      }
      // mkdtemp gives a 0700 dir: server `env` may hold secrets.
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bareagent-mcp-'));
      bridgePath = path.join(tmpDir, 'bridge.json');
    } else if (cfg.mcp && typeof cfg.mcp.bridgePath === 'string') {
      const p = path.resolve(cfgDir, cfg.mcp.bridgePath);
      if (p !== cfgDir && !p.startsWith(cfgDir + path.sep)) {
        process.stderr.write(`[cli] cfg.mcp.bridgePath must resolve inside the config directory (${cfgDir}); refusing ${p}\n`);
        process.exit(1);
      }
      bridgePath = p;
    } else {
      process.stderr.write('[cli] cfg.mcp must be an inline bridge config ({ servers }) or { bridgePath }\n');
      process.exit(1);
    }
    let mountFailed = false;
    let mountMsg;
    try {
      if (tmpDir) {
        // Inline config is the truth, never a cache: a fresh `discovered` and no `ttl` keep
        // createMCPBridge from running discovery, which could swap in a same-named HOME server.
        const inline = { discovered: new Date().toISOString(), servers: cfg.mcp.servers };
        fs.writeFileSync(bridgePath, JSON.stringify(inline), { mode: 0o600 });
      }
      mcpBridge = await createMCPBridge({
        bridgePath,
        servers: cfg.mcp.servers ? Object.keys(cfg.mcp.servers) : undefined,
        timeout: cfg.mcp.timeout || 15000,
        ...(cfg.mcp.passEnv !== undefined ? { passEnv: cfg.mcp.passEnv } : {}),
        ...(cfg.mcp.cwd !== undefined ? { cwd: cfg.mcp.cwd } : {}),
      });
      tools.push(...mcpBridge.tools);
    } catch (err) {
      // Exit AFTER the finally: process.exit() inside the catch would skip it and leak the temp file.
      mountFailed = true;
      mountMsg = err.message;
    } finally {
      if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best-effort */ } }
    }
    if (mountFailed) {
      process.stderr.write(`[cli] failed to mount MCP (cfg.mcp): ${mountMsg}\n`);
      process.exit(1);
    }
  }

  // Bareguard Gate (optional but strongly recommended for spawn children).
  // Fail-closed: if the config asks for a gate but wiring fails, exit non-zero
  // rather than run an ungoverned child agent.
  /** @type {Function | undefined} */
  let policy;
  /** @type {Function | undefined} */
  let onLlmResult;
  /** @type {Function | undefined} */
  let onToolResult;
  let gatedTools = tools;
  if (cfg.gate) {
    try {
      const { Gate } = await import('bareguard');
      const { wireGate } = require('../src/bareguard-adapter');

      // Headless humanChannel default: warn once, deny safely. Overridden if
      // the config explicitly sets humanChannel (rare in JSON, but supported
      // via a file path).
      let humanChannel = cfg.gate.humanChannel;
      if (typeof humanChannel === 'string') {
        // Allow `humanChannel: "./my-channel.js"` — load from a file relative to config.
        // The file is CommonJS (module.exports = fn) or ESM (export default fn).
        // Confine the resolved path to the config directory: a JSON config (data)
        // must not be able to load arbitrary code elsewhere on disk (e.g.
        // "../../evil.js"), which would execute outside the gate.
        const cfgDir = path.resolve(path.dirname(cfgPath));
        const fnPath = path.resolve(cfgDir, humanChannel);
        if (fnPath !== cfgDir && !fnPath.startsWith(cfgDir + path.sep)) {
          throw new Error(
            `gate.humanChannel must resolve inside the config directory (${cfgDir}); refusing to load ${fnPath}`,
          );
        }
        // import() reads the ESM default; require.resolve keeps extensionless paths
        // working, and the file URL is what import() needs on Windows.
        // A top-level await that never settles drains the event loop, which would exit 0.
        const onDrain = () => {
          process.stderr.write(`[cli] gate.humanChannel file ${fnPath} never finished loading. Refusing to run ungoverned (cfg.gate set).\n`);
          process.exit(1);
        };
        process.once('beforeExit', onDrain);
        try {
          humanChannel = (await import(pathToFileURL(require.resolve(fnPath)).href)).default;
        } finally {
          process.removeListener('beforeExit', onDrain);
        }
        if (typeof humanChannel !== 'function') {
          throw new Error(`gate.humanChannel file ${fnPath} does not export a function (module.exports or export default)`);
        }
      }
      if (typeof humanChannel !== 'function') {
        let warned = false;
        humanChannel = async (/** @type {any} */ event) => {
          if (!warned) {
            process.stderr.write(`[cli] no humanChannel configured — ${event.kind} on ${event.rule} auto-denying.\n`);
            warned = true;
          }
          return { decision: 'deny' };
        };
      }

      const gate = new Gate({ ...cfg.gate, humanChannel });
      await gate.init();
      const wired = wireGate(gate);
      policy = wired.policy;
      onLlmResult = wired.onLlmResult;
      onToolResult = wired.onToolResult;
      gatedTools = await wired.filterTools(tools);
    } catch (err) {
      process.stderr.write(`[cli] failed to wire bareguard: ${err.message}. Refusing to run ungoverned (cfg.gate set).\n`);
      process.exit(1);
    }
  } else if (cfg.ungoverned === true) {
    // Explicit opt-out. A config-driven / spawned agent runs with no policy,
    // budget, depth, or rate limits — every configured tool executes unchecked.
    process.stderr.write(
      '[cli] WARNING: running UNGOVERNED (cfg.ungoverned=true) — no policy/budget/depth/rate limits. ' +
      'All configured tools run unchecked.\n',
    );
  } else {
    // Fail-closed: a config with no `gate` is rejected rather than silently run
    // ungoverned. This is the path the LLM-callable `spawn` tool drives — without
    // it, a gate-less child config bypasses all governance (and recursive spawn is
    // unbounded, since maxDepth is only enforced by a wired Gate).
    process.stderr.write(
      '[cli] refusing to run: config has no `gate` block. A config-driven / spawned agent must be governed.\n' +
      '      Add a bareguard `gate` config, or set `"ungoverned": true` to explicitly opt out (not recommended).\n',
    );
    process.exit(1);
  }

  // Read ONE input record from stdin (JSON or raw string). Treat blank stdin
  // as no input — let the systemPrompt drive the loop alone.
  const stdin = await readStdin();
  const initialMessage = buildInitialMessage(cfg, stdin);

  const loop = new Loop({
    provider,
    system: cfg.systemPrompt || null,
    stream,
    policy,
    onLlmResult,
    onToolResult,
    onError: (/** @type {any} */ err, /** @type {any} */ meta) => {
      process.stderr.write(`[loop:error ${meta.source}] ${err.message}\n`);
    },
  });

  await loop.run([initialMessage], gatedTools);
  if (mcpBridge) await mcpBridge.close();
  // Stream's loop:done event has already been emitted; exit clean.
  process.exit(0);
}

/** @param {string} cfgPath */
function readConfig(cfgPath) {
  const abs = path.resolve(cfgPath);
  let raw;
  try { raw = fs.readFileSync(abs, 'utf8'); }
  catch (err) { throw new Error(`[cli] cannot read config at ${abs}: ${err.message}`); }
  try { return JSON.parse(raw); }
  catch (err) { throw new Error(`[cli] config at ${abs} is not valid JSON: ${err.message}`); }
}

function readStdin() {
  return new Promise((resolve) => {
    let buf = '';
    if (process.stdin.isTTY) return resolve('');
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { buf += chunk; });
    process.stdin.on('end', () => resolve(buf.trim()));
    // Safety: don't hang forever if stdin never closes.
    setTimeout(() => resolve(buf.trim()), 100).unref();
  });
}

/**
 * @param {any} cfg
 * @param {string} stdin
 */
function buildInitialMessage(cfg, stdin) {
  if (!stdin) {
    return { role: 'user', content: cfg.defaultPrompt || 'Begin.' };
  }
  // Try to parse as JSON; fall back to raw string.
  let parsed;
  try { parsed = JSON.parse(stdin); } catch { /* fine */ }
  if (parsed && typeof parsed === 'object') {
    if (typeof parsed.content === 'string') {
      return { role: 'user', content: parsed.content };
    }
    return { role: 'user', content: JSON.stringify(parsed) };
  }
  return { role: 'user', content: stdin };
}

/**
 * @param {string[]} names
 * @param {{ stream: InstanceType<typeof Stream> }} ctx
 * @returns {Promise<ToolDef[]>}
 */
async function resolveTools(names, ctx) {
  /** @type {ToolDef[]} */
  const tools = [];
  for (const name of names) {
    const resolved = await resolveOneTool(name, ctx);
    if (resolved) tools.push(...(Array.isArray(resolved) ? resolved : [resolved]));
  }
  return tools;
}

/**
 * @param {string} name
 * @param {{ stream: InstanceType<typeof Stream> }} ctx
 * @returns {Promise<ToolDef | ToolDef[] | null>}
 */
async function resolveOneTool(name, ctx) {
  switch (name) {
    case 'shell_read':
    case 'shell_grep':
    case 'shell_run':
    case 'shell_exec': {
      const { createShellTools } = require('../tools/shell');
      const { tools } = createShellTools();
      return tools.find(t => t.name === name) || null;
    }
    case 'shell_*': {
      const { createShellTools: createShellToolsAll } = require('../tools/shell');
      return createShellToolsAll().tools;
    }
    case 'spawn': {
      const { createSpawnTool } = require('../tools/spawn');
      return /** @type {ToolDef} */ (createSpawnTool({ stream: ctx.stream }).tool);
    }
    case 'defer': {
      const { createDeferTool } = require('../tools/defer');
      return /** @type {ToolDef} */ (createDeferTool().tool);
    }
    default:
      process.stderr.write(`[cli] unknown tool name in config: ${name}\n`);
      return null;
  }
}

// ─── Mode 1: stdio JSONL (legacy) ─────────────────────────────────────────

function runStdioMode() {
  const providerName = flag('provider') || 'openai';
  const model = flag('model');
  const stream = new Stream({ transport: new JsonlTransport() });
  const loop = new Loop({ provider: createProvider(providerName, model), stream });

  let pending = 0;
  let closing = false;

  const rl = createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    pending++;
    try {
      const req = JSON.parse(line);
      const messages = req.params?.messages || [
        { role: 'user', content: req.params?.goal || '' },
      ];
      const result = await loop.run(messages, []);
      stream.emit({ type: 'result', data: result });
    } catch (err) {
      stream.emit({ type: 'error', data: { error: err.message } });
    } finally {
      pending--;
      if (closing && pending === 0) process.exit(0);
    }
  });

  rl.on('close', () => {
    closing = true;
    if (pending === 0) process.exit(0);
  });
}

// ─── Shared: provider construction ────────────────────────────────────────

/**
 * @param {string} name
 * @param {string} [model]
 * @returns {Provider}
 */
function createProvider(name, model, opts = {}) {
  if (name === 'clipipe') {
    const { CLIPipeProvider } = require('../src/provider-clipipe');
    if (!opts.command) {
      process.stderr.write('[cli] provider "clipipe" requires a `command` in the config (or --command).\n');
      process.exit(1);
    }
    return new CLIPipeProvider({ command: opts.command, args: opts.args || [], ...(model && { model }) });
  }
  if (name === 'openai') {
    const { OpenAIProvider } = require('../src/provider-openai');
    return new OpenAIProvider({
      apiKey: process.env.OPENAI_API_KEY,
      ...(model && { model }),
    });
  }
  if (name === 'anthropic') {
    const { AnthropicProvider } = require('../src/provider-anthropic');
    return new AnthropicProvider({
      apiKey: process.env.ANTHROPIC_API_KEY,
      ...(model && { model }),
    });
  }
  if (name === 'ollama') {
    const { OllamaProvider } = require('../src/provider-ollama');
    return new OllamaProvider({
      ...(model && { model }),
      ...(flag('url') && { url: flag('url') }),
    });
  }
  process.stderr.write(`Unknown provider: ${name}\n`);
  process.exit(1);
}
