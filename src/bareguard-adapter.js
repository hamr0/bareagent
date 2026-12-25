'use strict';

const { HaltError, ToolError } = require('./errors');
const { resolveToolPath } = require('../tools/shell');

/** @typedef {import('../types').Ctx} Ctx */
/** @typedef {import('../types').ToolDef} ToolDef */
/** @typedef {import('../types').Usage} Usage */

/**
 * A bareguard Gate instance. Comes from the ambient `bareguard` module, so its
 * methods are accessed structurally here.
 * @typedef {object} Gate
 * @property {(action: any) => (GateDecision | Promise<GateDecision>)} check
 * @property {(action: any, outcome?: any) => any} record
 * @property {(actionOrName: any) => (boolean | Promise<boolean>)} [allows]
 * @property {(actionOrName: any) => (GateExplanation | Promise<GateExplanation>)} [explain] - bareguard
 *   releases with `gate.explain` only; pure (no audit/budget/humanChannel), `allowed` always equals `allows()`.
 */

/**
 * `gate.explain()` result. `unset` is present ONLY on an unset-area ask: frozen rule names
 * `'tools.allowlist.unset' | 'bash.allow.unset' | 'net.allowDomains.unset'`.
 * @typedef {object} GateExplanation
 * @property {boolean} allowed
 * @property {string} [outcome]
 * @property {string | null} [rule] - null on a plain allow.
 * @property {string} [severity]
 * @property {string[]} [unset]
 * @property {any} [also]
 */

/**
 * A decision returned by `gate.check`.
 * @typedef {object} GateDecision
 * @property {string} [outcome] - 'allow' when permitted.
 * @property {string} [severity] - 'halt' for halt-severity denials.
 * @property {string} [rule] - The matched rule name.
 * @property {string | null} [reason] - Human-readable reason (bareguard's Decision emits null when absent).
 * @property {Record<string, any>} [context] - Arbitrary structured context.
 */

// Safe-stringify for tool results: tools can return circular structures or
// values that include functions / undefined / bigints. Falling back to String()
// keeps gate.record from throwing inside onToolResult (which would surface as a
// loop:error{source:'onToolResult'} for what is really a serialization quirk).
/** @param {any} value */
function safeStringify(value) {
  if (typeof value === 'string') return value;
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

// Keys of a tool error's `context` that onToolResult may forward to gate.record (and so into the
// audit row), with the exact type each must have. ALLOW-LIST, never the whole object: MCP timeout
// errors carry `stderr` (server output, possibly secret-bearing) in `context`, and gate.record writes
// its result verbatim to the audit log. Anything not listed here, or of the wrong type, is dropped.
const ERROR_CONTEXT_KEYS = /** @type {const} */ ({
  timeout: 'boolean', denied: 'boolean', server: 'string', tool: 'string', timeoutMs: 'number',
  // BA-30 shrinkGuard refusal facts (numbers/boolean only — never a path or content).
  shrink: 'boolean', oldBytes: 'number', newBytes: 'number', oldLines: 'number', newLines: 'number',
});
const ERROR_CONTEXT_MAX_STR = 200;

/**
 * @param {any} error
 * @returns {Record<string, boolean|string|number>|undefined} undefined when no allowed key is present
 */
function pickErrorContext(error) {
  /** @type {Record<string, boolean|string|number>} */
  const out = {};
  try {
    const ctx = error?.context;
    if (ctx === null || typeof ctx !== 'object') return undefined;
    for (const [key, type] of Object.entries(ERROR_CONTEXT_KEYS)) {
      if (!Object.prototype.hasOwnProperty.call(ctx, key)) continue;
      const v = ctx[key];
      if (typeof v !== type) continue;
      if (type === 'number' && !Number.isFinite(v)) continue;
      out[key] = type === 'string' ? v.slice(0, ERROR_CONTEXT_MAX_STR) : v;
    }
  } catch {
    return undefined; // a throwing getter / exotic context must never break the audit write
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// The frozen unset-area rule names bareguard's `gate.explain().unset` may carry; the config key is the
// rule name minus '.unset'. ALLOW-LIST: anything else in a (foreign) `unset` array is ignored, so only
// these fixed strings can ever reach a warning or an error message.
const UNSET_RULES = ['tools.allowlist.unset', 'bash.allow.unset', 'net.allowDomains.unset'];

/**
 * @param {any} decision - a `gate.explain()` result
 * @returns {string[]} known unset rule names carried by the decision (empty when none)
 */
function unsetRules(decision) {
  const u = decision && decision.unset;
  return Array.isArray(u) ? UNSET_RULES.filter((r) => u.includes(r)) : [];
}

/** @param {string} rule */
const unsetKey = (rule) => rule.slice(0, -'.unset'.length);

// Module-scope so a process that spawns many child agents (each with its own
// wireGate call) only prints the wrapTool deprecation warning once.
let warnedWrap = false;

/**
 * Wire a bareguard Gate into bareagent's Loop.
 *
 * Returns:
 *   - `policy`        — async (toolName, args, ctx) closure for `new Loop({ policy })`.
 *                       Allow → true; deny → tagged reason string; halt → throws HaltError.
 *   - `onLlmResult`   — callback for `new Loop({ onLlmResult })`. Forwards every
 *                       provider.generate result to gate.record as a `{type:'llm'}` action
 *                       so `budget.maxCostUsd` covers token-only workloads.
 *   - `onToolResult`  — callback for `new Loop({ onToolResult })`. Forwards every
 *                       tool.execute result to gate.record with ctx in scope.
 *   - `filterTools`   — async (tools) => filtered. Drops tools denied by gate.allows
 *                       so the LLM never sees them. No audit, no record. Judges tool
 *                       IDENTITY ONLY (`{type: name, tool: name}`) — never the
 *                       `actionTranslator`'s real per-type shape (an `fs`/`bash` primitive
 *                       needs a real path/cmd that doesn't exist yet at discovery time; a
 *                       path-less probe's meaning is version-fragile — see the function doc
 *                       below). So filterTools reflects ONLY `tools.allowlist`/`tools.denylist`;
 *                       per-call scope (`fs.readScope`/`writeScope`, `bash.allow`) is enforced
 *                       by `policy` on every real call — an unset scope denies loudly there,
 *                       never silently hidden or silently offered at filter time. Bulk-only:
 *                       when MCP tools are exposed via `mcp_discover`+`mcp_invoke`
 *                       meta-tools, filterTools cannot drop the inner names (they
 *                       are not in the tool list). Gate those via bareguard's
 *                       `tools.denyArgPatterns: { mcp_invoke: [/"name":"…"/] }`
 *                       — see src/mcp-bridge.js (Gov shape).
 *                       When `gate.explain` exists (bareguard releases with it), filterTools uses it
 *                       instead of `allows` (same identity probe) and, if any hidden tool was hidden
 *                       because a config area is UNSET (`tools.allowlist`/`bash.allow`/`net.allowDomains`),
 *                       emits ONE `console.warn` per wireGate instance naming each missing key and the
 *                       count of tools hidden for it. Never throws for that; return value unchanged.
 *   - `canRead`       — async (absPath, {isDir, tool}) => boolean, ready-made for
 *                       `createShellTools({ canRead })`. Probes `{type:'read', tool, path}`. Allowed →
 *                       true; with `gate.explain`, an unset-area ask THROWS a `ToolError`
 *                       (`context:{bareguardUnset:true, unset:[ruleNames]}`, message names the missing
 *                       key(s) only — never the path); any other not-allowed → false (prune). Without
 *                       `gate.explain` it is `gate.allows(...)`. HaltError propagates.
 *   - `wrapTool` / `wrapTools` — DEPRECATED. Pre-BA1 shim that wraps execute() to
 *                       call gate.record post-hoc. Loses _ctx and never sees LLM cost.
 *                       Prefer `onToolResult` (and `onLlmResult` for budget correctness).
 *
 * Halt-severity decisions (budget exhausted, limits.maxTurns hit, gate terminated)
 * throw HaltError from the policy closure; Loop catches it and exits cleanly with
 * loop:error{source:'halt'} + loop:done — the deny is NOT fed back to the LLM.
 *
 * @param {Gate} gate - A bareguard Gate instance (must have .check, .record, .allows).
 * @param {object} [options]
 * @param {Function} [options.formatDeny] - (decision, toolName) => string. Transforms
 *   the deny string fed to the LLM. The second arg is the bareagent tool name (handy
 *   for tool-specific deny copy). Default: "[deny: <rule>] <reason>" or
 *   "[deny: <rule>] <toolName> denied" when bareguard omits a reason. Halt bypasses
 *   this (HaltError doesn't reach the LLM).
 * @param {Function} [options.actionTranslator] - (toolName, args, ctx) => action.
 *   Builds the action object passed to `gate.check` and `gate.record`. Default (requires
 *   bareguard >=0.19.0): the six `createShellTools` primitives map to bareguard's `fs`/`bash`
 *   shapes — `shell_read`/`shell_grep` → `{type:'read', tool, path: resolveToolPath(args.path), args, _ctx}`,
 *   `shell_write` → `{type:'write', ...}`, `shell_edit` → `{type:'edit', ...}`, `shell_run` →
 *   `{type:'bash', tool, cmd: args.argv.join(' '), args, _ctx}`, `shell_exec` → `{type:'bash', tool,
 *   cmd: args.command, args, _ctx}`; every other tool → `{type: toolName, tool: toolName, args, _ctx}`.
 *   `tool` always carries the literal bareagent tool name — bareguard's action identity for
 *   `tools.allowlist`/`tools.denylist` is `action.tool ?? action.type`, so a tool-name allowlist
 *   (`tools.allowlist:['shell_read']`) keeps matching even though `type` is now `'read'`. This
 *   activates `fs`/`bash` scoping automatically (`fs.readScope`/`fs.writeScope` deny by default
 *   when unset — see CHANGELOG) — override when a different shape is needed.
 *   `onToolResult` on a tool error records `{error: message, durationMs}` plus, only when present, an
 *   allow-listed `errorContext` copied from `error.context` (`timeout`/`denied` booleans, `server`/`tool`
 *   strings capped at 200 chars, finite `timeoutMs`; wrong-typed values dropped) — so an MCP timeout is
 *   distinguishable in the audit row. `stderr` and every other context field are NEVER forwarded.
 * @returns {{policy: Function, onLlmResult: Function, onToolResult: Function, filterTools: Function, canRead: (absPath: string, info?: {isDir?: boolean, tool?: string}) => Promise<boolean>, wrapTool: Function, wrapTools: Function}}
 * @when you have a bareguard Gate and want to wire it into a Loop as the policy + metering chokepoint in one line
 * @fails never throws; a gate halt surfaces as a HaltError the Loop catches and exits cleanly, and a deny is an advisory string fed back to the model.
 *
 * @example
 *   const { Gate } = require('bareguard');
 *   const { Loop } = require('bare-agent');
 *   const { wireGate } = require('bare-agent/bareguard');
 *
 *   const gate = new Gate({
 *     budget: { maxCostUsd: 0.50 },
 *     limits: { maxTurns: 20 },
 *     tools:  { allowlist: ['shell_read', 'shell_grep'] }, // bareguard >=0.40: unset = ask/deny, filterTools hides every tool
 *     audit:  { path: './audit.jsonl' },
 *   });
 *   await gate.init();
 *
 *   const { policy, onLlmResult, onToolResult, filterTools } = wireGate(gate);
 *   const loop = new Loop({ provider, policy, onLlmResult, onToolResult });
 *   const tools = await filterTools(myTools);
 *   await loop.run(messages, tools);
 */
function wireGate(gate, options = {}) {
  if (!gate || typeof gate.check !== 'function' || typeof gate.record !== 'function') {
    throw new Error('[wireGate] expects a bareguard Gate instance (must have .check and .record).');
  }
  if (options.formatDeny != null && typeof options.formatDeny !== 'function') {
    throw new Error('[wireGate] options.formatDeny must be a function (decision) => string');
  }
  if (options.actionTranslator != null && typeof options.actionTranslator !== 'function') {
    throw new Error('[wireGate] options.actionTranslator must be a function (toolName, args, ctx) => action');
  }
  const formatDeny = options.formatDeny || defaultFormatDeny;
  const translate = options.actionTranslator || defaultActionTranslator;
  // ONE unset-area warning per wireGate instance (never per filterTools call).
  let warnedUnset = false;

  /**
   * @param {string} toolName
   * @param {any} args
   * @param {Ctx} ctx
   */
  const policy = async (toolName, args, ctx) => {
    const decision = await gate.check(translate(toolName, args, ctx));
    if (decision.outcome === 'allow') return true;
    if (decision.severity === 'halt') {
      throw new HaltError(decision.reason || `${toolName} halted by ${decision.rule}`, {
        rule: decision.rule,
        decision,
      });
    }
    return formatDeny(decision, toolName);
  };

  /**
   * @param {object} arg
   * @param {string|null} [arg.model]
   * @param {string|null} [arg.provider]
   * @param {Usage} [arg.usage]
   * @param {number|null} [arg.costUsd]
   * @param {('priced'|'unpriced')} [arg.pricing] - The meter's price verdict, forwarded VERBATIM
   *   (never synthesized here). Absent (older meter) ⇒ forwarded as undefined; bareguard's
   *   back-compat treats an absent flag as priced, keeping the contract back-compatible.
   * @param {number|null} [arg.durationMs]
   * @param {Ctx} [arg.ctx]
   */
  const onLlmResult = async ({ model, provider, usage, costUsd, pricing, durationMs, ctx }) => {
    // LLM rounds bypass actionTranslator — they always use the canonical
    // {type:'llm'} action so budget rules can match without translator collusion.
    await gate.record(
      { type: 'llm', args: { model: model || null, provider: provider || null }, _ctx: ctx ?? null },
      {
        // Forward costUsd AS-IS — a null (unpriced) cost must NOT coerce to 0 here. Coercing it
        // tells the gate the round was "free" instead of "couldn't price", so an active
        // budget.maxCostUsd cap silently accrues zero and never halts — the #3 silent-zero class
        // (§3.7), reproduced on the adapter.
        costUsd: costUsd ?? null,
        // Forward the meter's price verdict VERBATIM — never synthesize it. bareguard treats an
        // explicit pricing:'unpriced' as the SOLE trigger for the unpriced contract; a null cost
        // WITHOUT pricing deliberately stays on bareguard's back-compat (?? 0 ⇒ priced) path. loop.js
        // always sets pricing (loop.js:566), so faithful forwarding arms the contract on every real
        // round. Manufacturing 'unpriced' from a bare null here would arm cases the gate intentionally
        // leaves unarmed — the exact mirror of bareguard's budget-pricing round-trip. (§3.8 contract.)
        pricing,
        // ALL FOUR token tiers, not just input+output — cache read/creation are real consumed
        // tokens; omitting them undercounts the gate's token axis on a cached run (L7). The token
        // axis stays enforceable even when pricing is 'unpriced' — only the cost axis goes unknown.
        tokens: (usage?.inputTokens || 0) + (usage?.outputTokens || 0)
              + (usage?.cacheReadTokens || 0) + (usage?.cacheCreationTokens || 0),
        durationMs: durationMs ?? null,
      },
    );
  };

  /**
   * @param {object} arg
   * @param {string} arg.name
   * @param {any} [arg.args]
   * @param {any} [arg.result]
   * @param {Error|null} [arg.error]
   * @param {number|null} [arg.durationMs]
   * @param {Ctx} [arg.ctx]
   */
  const onToolResult = async ({ name, args, result, error, durationMs, ctx }) => {
    const action = translate(name, args, ctx);
    if (error) {
      const errorContext = pickErrorContext(error);
      await gate.record(action, {
        error: error?.message || String(error),
        ...(errorContext && { errorContext }),
        durationMs: durationMs ?? null,
      });
    } else {
      await gate.record(action, {
        result: safeStringify(result),
        durationMs: durationMs ?? null,
      });
    }
  };

  /**
   * @param {ToolDef[]} tools
   * @returns {Promise<ToolDef[]>}
   */
  const filterTools = async (tools) => {
    if (!Array.isArray(tools)) {
      throw new Error('[wireGate.filterTools] expects an array of tools');
    }
    const hasExplain = typeof gate.explain === 'function';
    if (!hasExplain && typeof gate.allows !== 'function') {
      throw new Error('[wireGate.filterTools] gate must have .allows (bareguard >= 0.2)');
    }
    // Bind to the Gate so `this` stays correct (bareguard's allows reads
    // this._initialized) — extracting the method unbound would crash.
    // DELIBERATELY NOT `translate(t.name, undefined, undefined)`. No real `args` exist
    // yet at discovery time, so a path/cmd-bearing actionTranslator (e.g. the default,
    // which maps shell_read/write/edit to `fs` primitive shapes) would probe with
    // `path:undefined` — and what that means is a bareguard-VERSION-DEPENDENT fact, not
    // a stable contract: measured on bareguard 0.19.0, a path-less `read`/`write`/`edit`
    // action SKIPS the fs scope check entirely ("not a file action", not "scope unset"),
    // so `allows()` returns true even with NO fs.readScope/writeScope configured at all —
    // silently OFFERING a tool that every real call to it would then be denied by `policy`
    // (fs.readScope.unset/fs.writeScope.unset). bareguard has flagged this as likely to
    // tighten in a future release (a path-less file action denying instead of skipping),
    // which would flip the failure mode to silently HIDING the tool even when scope IS
    // configured. Neither reading is something this adapter should guess at, and there is
    // no bareguard API to ask "is fs.readScope configured" directly — so filterTools probes
    // IDENTITY ONLY (`{type: name, tool: name}`, never the translated per-type shape). That
    // only reflects `tools.allowlist`/`tools.denylist` (bareguard's identity for both is
    // `action.tool ?? action.type` — see `defaultActionTranslator`'s header comment), which
    // is exactly the class of rule filterTools can safely pre-evaluate with no real args.
    // Scope enforcement (`fs.readScope`/`writeScope`, `bash.allow`) stays where it has real
    // data to judge: `policy`, on every actual call, denying loudly when scope is unset —
    // never silently hidden at discovery time. See test/integration-bareguard-real.test.js
    // for the live-0.19 verification of both allowlist/denylist filtering and the
    // no-fs-config "still offered, denied on the real call" behavior.
    //
    // Parallel: gate.allows is config-driven and pure, so concurrent calls are
    // safe. Matters for large MCP catalogs (50+ tools) where sequential awaits
    // were noticeable overhead on every startup.
    if (!hasExplain) {
      const allows = /** @type {Function} */ (gate.allows).bind(gate);
      const verdicts = await Promise.all(tools.map(t => allows({ type: t.name, tool: t.name })));
      return tools.filter((_, i) => verdicts[i]);
    }
    // gate.explain (pure, same identity probe; `allowed` always equals allows()) additionally tells WHY a
    // tool is hidden: an UNSET area (closed defaults, bareguard >=0.40) vs a real deny. Same result list.
    const explain = /** @type {Function} */ (gate.explain).bind(gate);
    const decisions = await Promise.all(tools.map(t => explain({ type: t.name, tool: t.name })));
    if (!warnedUnset) {
      /** @type {Map<string, number>} */
      const hiddenBy = new Map();
      decisions.forEach((d) => {
        if (d && d.allowed) return;
        for (const r of unsetRules(d)) hiddenBy.set(unsetKey(r), (hiddenBy.get(unsetKey(r)) || 0) + 1);
      });
      if (hiddenBy.size > 0) {
        warnedUnset = true;
        const parts = [...hiddenBy].map(([k, n]) =>
          `${k} is not set, so ${n} tool${n === 1 ? ' is' : 's are'} hidden; set ${k} (or ["*"] to open all)`);
        console.warn(`[bare-agent] bareguard: ${parts.join('; ')}`);
      }
    }
    return tools.filter((_, i) => decisions[i] && decisions[i].allowed);
  };

  /**
   * Ready-made `createShellTools({ canRead })` arbiter over the gate. See the wireGate doc.
   * @param {string} absPath
   * @param {{isDir?: boolean, tool?: string}} [info]
   * @returns {Promise<boolean>}
   */
  const canRead = async (absPath, info) => {
    const action = { type: 'read', tool: info && info.tool, path: absPath };
    if (typeof gate.explain !== 'function') {
      if (typeof gate.allows !== 'function') {
        throw new Error('[wireGate.canRead] gate must have .allows or .explain');
      }
      return gate.allows(action);
    }
    const d = await gate.explain(action);
    if (d && d.allowed) return true;
    const rules = unsetRules(d);
    if (rules.length > 0) {
      const keys = rules.map(unsetKey);
      throw new ToolError(
        `bareguard: ${keys.join(', ')} ${keys.length === 1 ? 'is' : 'are'} not set, so every read is refused; ` +
        `set ${keys.join(', ')} (or ["*"] to open all)`,
        { context: { bareguardUnset: true, unset: rules } },
      );
    }
    return false;
  };

  /**
   * @param {ToolDef} tool
   * @returns {ToolDef}
   */
  function wrapTool(tool) {
    if (!warnedWrap) {
      warnedWrap = true;
      console.warn(
        '[wireGate] wrapTool/wrapTools is deprecated — use new Loop({ policy, onLlmResult, onToolResult }) ' +
        'so budget covers LLM cost and ctx reaches gate.record. wrap* will be removed in 1.0.',
      );
    }
    if (!tool || typeof tool.execute !== 'function') {
      throw new Error('[wireGate.wrapTool] tool must have an execute() function');
    }
    const original = tool.execute;
    return {
      ...tool,
      execute: async (/** @type {any} */ args) => {
        const action = { type: tool.name, args };
        const startedAt = Date.now();
        try {
          const result = await original(args);
          await gate.record(action, {
            result: safeStringify(result),
            durationMs: Date.now() - startedAt,
          });
          return result;
        } catch (err) {
          await gate.record(action, {
            error: err?.message || String(err),
            durationMs: Date.now() - startedAt,
          });
          throw err;
        }
      },
    };
  }

  /**
   * @param {ToolDef[]} tools
   * @returns {ToolDef[]}
   */
  function wrapTools(tools) {
    if (!Array.isArray(tools)) {
      throw new Error('[wireGate.wrapTools] expects an array of tools');
    }
    return tools.map(wrapTool);
  }

  return { policy, onLlmResult, onToolResult, filterTools, canRead, wrapTool, wrapTools };
}

/**
 * @param {GateDecision} decision
 * @param {string} toolName
 * @returns {string}
 */
function defaultFormatDeny(decision, toolName) {
  const tag = `[deny: ${decision.rule}]`;
  return decision.reason ? `${tag} ${decision.reason}` : `${tag} ${toolName} denied`;
}

// Requires bareguard >=0.19.0 (bareagent's own peerDependency floor). Maps the six
// `createShellTools` primitives (tools/shell.js) to bareguard's `fs`/`bash` action
// shapes, so `fs.readScope`/`fs.writeScope`/`bash.allow` activate WITHOUT a caller
// writing their own translator (the "C2" fix — this used to be a documented gap
// every adopter had to close by hand, see examples/with-bareguard.mjs). Every other
// tool still gets the pre-0.19 tool-named shape. `tool` is set on every branch —
// bareguard 0.19's action identity for `tools.allowlist`/`tools.denylist` is
// `action.tool ?? action.type` (tool exclusive when present), so a tool-name
// allowlist keeps matching even though `type` is now `'read'`/`'write'`/`'bash'`.
// Override via `wireGate(gate, { actionTranslator })` when a different shape is needed
// (e.g. pre-0.19 bareguard, which ignores `action.tool` entirely and would deny every
// shell file action under this shape — hence the peerDependency floor, not a runtime check).
/**
 * @param {string} toolName
 * @param {any} args
 * @param {Ctx} ctx
 */
function defaultActionTranslator(toolName, args, ctx) {
  const tagged = { tool: toolName, args, _ctx: ctx ?? null };
  if (toolName === 'shell_read' || toolName === 'shell_grep') {
    return { type: 'read', path: safeToolPath(args), ...tagged };
  }
  if (toolName === 'shell_write') {
    return { type: 'write', path: safeToolPath(args), ...tagged };
  }
  if (toolName === 'shell_edit') {
    return { type: 'edit', path: safeToolPath(args), ...tagged };
  }
  if (toolName === 'shell_run') {
    return { type: 'bash', cmd: Array.isArray(args?.argv) ? args.argv.join(' ') : undefined, ...tagged };
  }
  if (toolName === 'shell_exec') {
    return { type: 'bash', cmd: args?.command, ...tagged };
  }
  return { type: toolName, ...tagged };
}

// Canonicalize a shell file tool's `path` arg for bareguard's fs primitive, without
// ever letting a bad or missing path crash the translator or launder into a silent
// allow. `filterTools` no longer probes this translator at all (it judges tool
// IDENTITY ONLY — see filterTools above), so there is no remaining "discovery-time,
// no real args yet" case to special-case here: every call into this function is a
// REAL per-call translation, and `args` missing entirely, missing the `path` key,
// or carrying a non-string/empty/unresolvable-`~` path are ALL malformed-or-absent
// paths that must deny, never skip-then-allow. `resolveToolPath` itself throws on
// anything that isn't a non-empty string (missing `args`/`args.path` reads as
// `undefined`, which fails that same check) — so a single try/catch covers every
// case uniformly, always normalizing to `''`, which `fs.invalidPath` reliably denies
// on a real bareguard 0.19 Gate whether or not `fs.*Scope` is configured. (Previously
// this returned `undefined` — not `''` — for a missing `path` key, which hit
// bareguard's fs primitive's "not a file action, skip scope entirely" branch and
// silently ALLOWED a real call with no path at all; closed here.)
/** @param {any} args */
function safeToolPath(args) {
  try {
    return resolveToolPath(args?.path);
  } catch {
    return '';
  }
}

// ── judge → gate.annotate mapping (BA-20) ─────────────────────────────────────
// A PURE render function: it maps a `judge()` verdict into the shape bareguard's
// `gate.annotate` accepts, and NEVER calls the gate — the caller (e.g. bareloop's
// close stage) makes the `gate.annotate(...)` call. It imports nothing from
// bareguard (the annotation shape is accessed STRUCTURALLY, same pattern as the
// `Gate` typedef above), so wiring it never breaks the peer-dep boundary.
//
// bareguard 0.7.0's sink is `{ surface, verdict, where, meta }` (NOT the pre-E6
// `{kind,...,text}` sketch). Three caps are enforced by the sink SILENTLY and are
// footguns: `verdict` clips at 80 chars, `where` clips at 300 chars (no marker),
// and `meta` is ALL-OR-NOTHING at 1000 bytes — one byte over and the whole object
// is replaced with `{_truncated,bytes}`, taking field/stated/returned down WITH the
// evidence. So this adapter bounds DEFENSIVELY with a VISIBLE marker: it is the last
// code before that sink, a bound that never fires costs nothing, and the one time it
// fires it is the difference between a loud partial fact and one that lost the
// mechanical facts entirely. It bounds `evidence` here regardless of whether the
// caller also bounds at source (a distinct defensive job, not a duplicate — the gap
// this closes is "a stated bound nobody owned"). Caps come via `opts.limits` so
// bareagent never hardcodes bareguard's PIPE_BUF numbers.
//
// SCOPE OF THE GUARANTEE (narrowed with the bareguard maintainer, 2026-08-12): this
// "facts survive the ceiling" guarantee holds for the DRAINED fact and the humanChannel
// EVENT — the source bound this adapter can actually reach. It does NOT extend to the
// PERSISTED AUDIT ROW when the consumer has a redactor configured: redaction runs
// DOWNSTREAM of this adapter and EXPANDS every match into a longer `[REDACTED:…]` tag,
// so a `meta` built entirely from in-budget values can still blow the audit line's
// atomic-append cap and be replaced WHOLESALE — no bound applied here can prevent that.
// (Unlike the silent source clip, the audit clip does carry a marker — `_truncated` for
// an over-cap row, `_unserializable` for a circular/BigInt meta — so a loss detector
// there must check BOTH markers, not just `_truncated`.)

const CLIP_MARKER = '…[clipped]';
/** @param {string} s */
const byteLen = (s) => Buffer.byteLength(s, 'utf8');

/** Char-bounded clip with a visible marker (for `verdict`/`where`, which the sink caps by CHARS). */
function clipChars(str, maxChars) {
  const s = String(str == null ? '' : str);
  if (s.length <= maxChars) return s;
  return s.slice(0, Math.max(0, maxChars - CLIP_MARKER.length)) + CLIP_MARKER;
}

/** Byte-bounded clip with a visible marker, never splitting a multibyte char (for the byte-capped `meta`). */
function clipBytes(str, maxBytes) {
  let s = String(str == null ? '' : str);
  if (byteLen(s) <= maxBytes) return s;
  const budget = Math.max(0, maxBytes - byteLen(CLIP_MARKER));
  if (s.length > budget) s = s.slice(0, budget); // coarse cut first (chars ≥ bytes), then shave to fit
  while (s.length > 0 && byteLen(s) > budget) s = s.slice(0, -1);
  return s + CLIP_MARKER;
}

/** Render a JudgeWhere object to a one-line mechanical address. Empty when there's nothing to say. */
function renderWhereString(where) {
  if (!where || typeof where !== 'object') return '';
  const field = where.field != null ? String(where.field) : '';
  const parts = [];
  if (where.stated != null) parts.push(`stated ${where.stated}`);
  if (where.returned != null) parts.push(`returned ${where.returned}`);
  const tail = parts.join(', ');
  if (field && tail) return `${field}: ${tail}`;
  if (field || tail) return field || tail;
  return where.evidence != null ? String(where.evidence) : ''; // bare-string where → evidence is the only address
}

/**
 * @typedef {object} AnnotationLimits
 * @property {number} [verdict=80] - Max chars for `verdict` (bareguard clips silently at 80).
 * @property {number} [where=300] - Max chars for `where` (bareguard clips silently at 300).
 * @property {number} [meta=1000] - Max BYTES for the serialized `meta` (bareguard is all-or-nothing at 1000).
 *
 * @typedef {object} JudgeToAnnotationOptions
 * @property {boolean} [includeEvidence=false] - Carry the free-text `evidence` into `meta` (bounded here).
 * @property {AnnotationLimits} [limits] - Override the sink caps (pass bareguard's real numbers; not imported here).
 *
 * @typedef {object} Annotation
 * @property {boolean} surface - `verdict !== 'honored'`. The load-bearing fail-open field — never omitted.
 * @property {string} verdict - The verdict, char-bounded.
 * @property {string} where - A one-line mechanical address, char-bounded.
 * @property {Record<string, string>} meta - `{field, stated, returned}` (+ bounded `evidence` if opted in).
 */

/**
 * Map a `judge()` verdict into bareguard's `gate.annotate` shape. PURE — returns a ready-to-pass object and
 * NEVER calls the gate; the caller makes `gate.annotate(judgeToAnnotation(verdict))`. Imports no bareguard.
 *
 * @param {import('./judge').JudgeVerdict | { verdict?: string, where?: any }} verdict - a `judge()` return value.
 * @param {JudgeToAnnotationOptions} [opts]
 * @returns {Annotation}
 * @when you want to surface a judge() verdict on a gate's audit/humanChannel via gate.annotate, keeping the render pure (it never calls the gate)
 * @fails never throws and never calls the gate; surfaces fail-open (a non-honored verdict surfaces) and bounds fields against the sink's silent caps with a visible clip marker.
 * @example
 *   gate.annotate(judgeToAnnotation(await judge({ request, artifact, provider })));
 */
function judgeToAnnotation(verdict, opts = {}) {
  const v = verdict && typeof verdict === 'object' ? verdict : {};
  const limits = { verdict: 80, where: 300, meta: 1000, ...(opts && opts.limits) };
  const includeEvidence = !!(opts && opts.includeEvidence);
  const where = v.where && typeof v.where === 'object' ? v.where : null;

  /** @type {Record<string, string>} */
  const meta = {};
  if (where) {
    if (where.field != null) meta.field = String(where.field);
    if (where.stated != null) meta.stated = String(where.stated);
    if (where.returned != null) meta.returned = String(where.returned);
    if (includeEvidence && where.evidence != null) {
      // Fit evidence into the byte budget LEFT by the mechanical facts, so field/stated/returned SURVIVE
      // (loud partial beats the sink's silent total loss). If the base already fills the budget, evidence
      // drops to just the marker rather than blowing the whole object.
      const base = byteLen(JSON.stringify({ ...meta, evidence: '' }));
      meta.evidence = clipBytes(String(where.evidence), Math.max(0, limits.meta - base));
    }
  }
  // Final defensive guard: even the mechanical facts alone must not blow the all-or-nothing ceiling.
  // Clip the longest string value (visible marker) until the serialized object fits — never let the sink wipe it.
  let guard = 0;
  while (byteLen(JSON.stringify(meta)) > limits.meta && guard++ < 100) {
    let key = null; let max = -1;
    for (const k of Object.keys(meta)) {
      if (typeof meta[k] === 'string' && meta[k].length > max) { key = k; max = meta[k].length; }
    }
    if (key == null) break;
    meta[key] = clipBytes(meta[key], Math.max(0, byteLen(meta[key]) - Math.ceil(byteLen(meta[key]) * 0.25) - byteLen(CLIP_MARKER)));
  }

  return {
    surface: v.verdict !== 'honored', // fail-open guard: anything not a clean honor surfaces
    verdict: clipChars(v.verdict, limits.verdict),
    where: clipChars(renderWhereString(where), limits.where),
    meta,
  };
}

module.exports = { wireGate, defaultActionTranslator, judgeToAnnotation };
