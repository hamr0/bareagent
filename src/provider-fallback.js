'use strict';

/** @typedef {import('../types').Provider} Provider */
/** @typedef {import('../types').Message} Message */
/** @typedef {import('../types').ToolDef} ToolDef */
/** @typedef {import('../types').GenerateResult} GenerateResult */

/**
 * @typedef {object} FallbackOptions
 * @property {(error: any, index: number) => boolean} [shouldFallback] - Return false to stop.
 * @property {(error: any, fromIndex: number, toIndex: number) => void} [onFallback] - Callback.
 */

/**
 * NOTE: per-call `generate()` options (incl. `thinking`, `toolChoice`) are forwarded UNCHANGED to EVERY provider in the chain. For a
 * mixed-vendor chain (e.g. OpenAI-compat DeepSeek + Anthropic) set `thinking` on each provider's CONSTRUCTOR instead of per-call,
 * or a value shaped for one vendor lands in another's `body.thinking` on fallback.
 * The normalized `thinkingMode: 'on'|'off'` is the exception: reaching every provider is CORRECT for it (each maps it to its own
 * request shape); a provider that cannot honor it (CLIPipe, a measured non-switchable model) throws `ValidationError`, which the chain
 * treats like any failure.
 */
class FallbackProvider {
  /**
   * Provider that tries multiple providers in order.
   * @param {Provider[]} providers - Ordered list of providers with generate().
   * @param {FallbackOptions} [options={}]
   * @throws {Error} `[FallbackProvider] requires at least one provider` — when providers is empty.
   * @when you want to try several providers in order, failing over to the next when one errors — resilience across tiers or vendors
   * @fails throws if given no providers; returns the first provider's success, else propagates the last provider's error.
   * @example
   *   const provider = new FallbackProvider([primary, backup]);
   */
  constructor(providers, options = {}) {
    if (!Array.isArray(providers) || providers.length === 0) {
      throw new Error('[FallbackProvider] requires at least one provider');
    }
    this.providers = providers;
    this.shouldFallback = options.shouldFallback || (() => true);
    this.onFallback = options.onFallback || null;
  }

  /**
   * True when ANY member owns its own turn cycle (e.g. CLIPipe native tool mode), so the Loop's
   * construction-time guards for options a native member would leave silently dead (assemble/trim,
   * checkArgs) fire through the chain — the chain may fall through to that member at any call.
   * @type {boolean}
   */
  get ownsCycle() {
    return this.providers.some((p) => !!p.ownsCycle);
  }

  /**
   * True when some cycle-owning member carries NO policy of its own. A Loop-level `policy` never reaches a
   * native member's tool calls, so it is only safe when every such member is gated itself; the Loop's
   * policy guard reads this (mirrors its direct-provider rule `ownsCycle && !provider.policy`). A nested
   * chain member answers through its own `ungatedCycleOwner`.
   * @type {boolean}
   */
  get ungatedCycleOwner() {
    return this.providers.some((p) => p.ungatedCycleOwner ?? (!!p.ownsCycle && !p.policy));
  }

  /**
   * Generate using first available provider.
   * @param {Message[]} messages
   * @param {ToolDef[]} [tools=[]]
   * @param {Record<string, any>} [options={}]
   * @returns {Promise<GenerateResult>}
   * @throws {AggregateError} When all providers fail.
   */
  async generate(messages, tools = [], options = {}) {
    /** @type {any[]} */
    const errors = [];

    for (let i = 0; i < this.providers.length; i++) {
      try {
        return await this.providers[i].generate(messages, tools, options);
      } catch (err) {
        errors.push(err);
        if (i < this.providers.length - 1) {
          if (!this.shouldFallback(err, i)) throw err;
          this.onFallback?.(err, i, i + 1);
        }
      }
    }

    throw new AggregateError(errors, '[FallbackProvider] all providers failed');
  }
}

module.exports = { FallbackProvider };
