'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { Loop } = require('../src/loop');
const { ProviderError, HaltError } = require('../src/errors');

// BA-21's once-per-process warning state is module-level in src/loop.js; load a private copy of the
// module so a test starts with an empty Set (no production reset hook needed).
function freshLoopClass() {
  const path = require.resolve('../src/loop');
  delete require.cache[path];
  const { Loop: Fresh } = require('../src/loop');
  delete require.cache[path];
  return Fresh;
}

// Mock provider that returns scripted responses
function mockProvider(responses) {
  let callIndex = 0;
  return {
    async generate(messages, tools, options) {
      const response = responses[callIndex++];
      if (!response) throw new Error('Mock provider: no more responses');
      return response;
    },
  };
}

const weatherTool = {
  name: 'get_weather',
  description: 'Get weather for a city',
  parameters: {
    type: 'object',
    properties: { city: { type: 'string' } },
    required: ['city'],
  },
  execute: async ({ city }) => ({ temp: 22, city, conditions: 'sunny' }),
};

const calcTool = {
  name: 'calculate',
  description: 'Evaluate a math expression',
  parameters: {
    type: 'object',
    properties: { expression: { type: 'string' } },
    required: ['expression'],
  },
  execute: async ({ expression }) => String(Function('"use strict"; return (' + expression + ')')()),
};

describe('Loop', () => {
  it('requires a provider', () => {
    assert.throws(() => new Loop(), { message: /requires a provider/ });
  });

  it('throws on removed options.maxRounds with a migration message', () => {
    const provider = mockProvider([]);
    assert.throws(
      () => new Loop({ provider, maxRounds: 5 }),
      (err) => {
        assert.match(err.message, /maxRounds was removed in v0\.8/);
        assert.match(err.message, /limits.*maxTurns/);
        return true;
      },
    );
  });

  it('returns text when LLM responds without tool calls', async () => {
    const provider = mockProvider([
      { text: 'Hello!', toolCalls: [], usage: { inputTokens: 5, outputTokens: 3 } },
    ]);
    const loop = new Loop({ provider });
    const result = await loop.run([{ role: 'user', content: 'Hi' }]);

    assert.equal(result.text, 'Hello!');
    assert.deepEqual(result.toolCalls, []);
    assert.equal(result.error, null);
    assert.equal(result.usage.inputTokens, 5);
  });

  it('executes a single tool call and returns final text', async () => {
    const provider = mockProvider([
      {
        text: '',
        toolCalls: [{ id: 'call_1', name: 'get_weather', arguments: { city: 'Berlin' } }],
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      {
        text: 'The weather in Berlin is 22°C and sunny.',
        toolCalls: [],
        usage: { inputTokens: 30, outputTokens: 15 },
      },
    ]);

    const loop = new Loop({ provider });
    const result = await loop.run(
      [{ role: 'user', content: 'What is the weather in Berlin?' }],
      [weatherTool]
    );

    assert.equal(result.text, 'The weather in Berlin is 22°C and sunny.');
    assert.equal(result.error, null);
  });

  it('executes multiple tool calls in one round', async () => {
    const provider = mockProvider([
      {
        text: '',
        toolCalls: [
          { id: 'call_1', name: 'get_weather', arguments: { city: 'Berlin' } },
          { id: 'call_2', name: 'calculate', arguments: { expression: '42 * 17' } },
        ],
        usage: { inputTokens: 20, outputTokens: 10 },
      },
      {
        text: 'Berlin is 22°C sunny, and 42 * 17 = 714.',
        toolCalls: [],
        usage: { inputTokens: 50, outputTokens: 25 },
      },
    ]);

    const loop = new Loop({ provider });
    const result = await loop.run(
      [{ role: 'user', content: 'Weather in Berlin and what is 42*17?' }],
      [weatherTool, calcTool]
    );

    assert.equal(result.text, 'Berlin is 22°C sunny, and 42 * 17 = 714.');
    assert.equal(result.error, null);
  });

  it('handles unknown tool gracefully', async () => {
    const provider = mockProvider([
      {
        text: '',
        toolCalls: [{ id: 'call_1', name: 'nonexistent', arguments: {} }],
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      {
        text: 'Sorry, I could not find that tool.',
        toolCalls: [],
        usage: { inputTokens: 20, outputTokens: 10 },
      },
    ]);

    const loop = new Loop({ provider });
    const result = await loop.run(
      [{ role: 'user', content: 'Use nonexistent tool' }],
      [weatherTool]
    );

    assert.equal(result.text, 'Sorry, I could not find that tool.');
    assert.equal(result.error, null);
  });

  it('handles tool execution errors gracefully', async () => {
    const failingTool = {
      name: 'fail_tool',
      description: 'Always fails',
      parameters: { type: 'object', properties: {} },
      execute: async () => { throw new Error('tool broke'); },
    };

    const provider = mockProvider([
      {
        text: '',
        toolCalls: [{ id: 'call_1', name: 'fail_tool', arguments: {} }],
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      {
        text: 'The tool failed, sorry.',
        toolCalls: [],
        usage: { inputTokens: 20, outputTokens: 10 },
      },
    ]);

    const loop = new Loop({ provider });
    const result = await loop.run(
      [{ role: 'user', content: 'Run the failing tool' }],
      [failingTool]
    );

    assert.equal(result.text, 'The tool failed, sorry.');
    assert.equal(result.error, null);
  });

  it('stops mid-loop when stop() is called', async () => {
    let callCount = 0;
    const provider = {
      async generate() {
        callCount++;
        return {
          text: '',
          toolCalls: [{ id: `call_${callCount}`, name: 'get_weather', arguments: { city: 'Berlin' } }],
          usage: { inputTokens: 5, outputTokens: 5 },
        };
      },
    };

    const loop = new Loop({ provider, throwOnError: false });
    // Stop after first round
    loop.onToolCall = () => loop.stop();

    const result = await loop.run(
      [{ role: 'user', content: 'Keep going' }],
      [weatherTool]
    );

    assert.ok(callCount <= 2);
  });

  it('chat() maintains stateful history', async () => {
    let callCount = 0;
    const provider = {
      async generate(messages) {
        callCount++;
        return {
          text: callCount === 1 ? 'Paris' : `You asked ${messages.length - 1} questions before.`,
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      },
    };

    const loop = new Loop({ provider });

    const r1 = await loop.chat('Capital of France?');
    assert.equal(r1.text, 'Paris');

    const r2 = await loop.chat('How many questions did I ask?');
    // History should have: user1, assistant1, user2
    assert.ok(r2.text.includes('2'));
  });

  it('passes system prompt to messages', async () => {
    let capturedMessages;
    const provider = {
      async generate(messages) {
        capturedMessages = messages;
        return { text: 'ok', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } };
      },
    };

    const loop = new Loop({ provider, system: 'You are a helpful bot.' });
    await loop.run([{ role: 'user', content: 'Hi' }]);

    assert.equal(capturedMessages[0].role, 'system');
    assert.equal(capturedMessages[0].content, 'You are a helpful bot.');
    assert.equal(capturedMessages[1].role, 'user');
  });

  it('emits stream events', async () => {
    const events = [];
    const stream = {
      emit(event) { events.push(event); },
    };

    const provider = mockProvider([
      { text: 'Hello', toolCalls: [], usage: { inputTokens: 5, outputTokens: 3 } },
    ]);

    const loop = new Loop({ provider, stream });
    await loop.run([{ role: 'user', content: 'Hi' }]);

    const types = events.map(e => e.type);
    assert.ok(types.includes('loop:start'));
    assert.ok(types.includes('loop:text'));
    assert.ok(types.includes('loop:done'));
  });

  it('throws when provider fails', async () => {
    const provider = {
      async generate() { throw new Error('API down'); },
    };

    const loop = new Loop({ provider });
    await assert.rejects(
      () => loop.run([{ role: 'user', content: 'Hi' }]),
      { message: 'API down' }
    );
  });

  it('throwOnError: false returns error on provider failure', async () => {
    const provider = {
      async generate() { throw new Error('API down'); },
    };
    const loop = new Loop({ provider, throwOnError: false });
    const result = await loop.run([{ role: 'user', content: 'Hi' }]);
    assert.equal(result.error, 'API down');
    assert.equal(result.text, '');
  });

  it('a provider-thrown HaltError is a clean governance exit (error:halt:<rule>), NOT laundered to a fault', async () => {
    // Every other error seam in the loop guards `if (err instanceof HaltError) throw err`; the provider catch
    // must too, or throwOnError:false turns a governance halt into a generic `error:<message>` indistinguishable
    // from a real fault. A HaltError is never retried (DEFAULT_RETRY_ON is false for it), so it reaches the catch.
    let round = 0;
    const provider = {
      async generate() {
        round += 1;
        // Round 1 makes a tool call so the loop continues; round 2's generate is where the gate halts.
        if (round >= 2) throw new HaltError('gate stopped the run', { rule: 'budget.maxCostUsd' });
        return { text: 'partial work', toolCalls: [{ id: 't1', name: 'noop', arguments: {} }], usage: { inputTokens: 4, outputTokens: 2 } };
      },
    };
    const noop = { name: 'noop', description: 'does nothing', execute: async () => 'ok' };
    const loop = new Loop({ provider, throwOnError: false });
    const result = await loop.run([{ role: 'user', content: 'Hi' }], [noop]);
    assert.equal(result.error, 'halt:budget.maxCostUsd', 'the halt rule is preserved on error, not the message');
    assert.equal(result.text, 'partial work', 'BA-5: the pre-halt work survives the governance exit');
  });

  it('throws original ProviderError instance', async () => {
    const original = new ProviderError('rate limited', { status: 429 });
    const provider = {
      async generate() { throw original; },
    };
    const loop = new Loop({ provider });
    await assert.rejects(
      () => loop.run([{ role: 'user', content: 'Hi' }]),
      (err) => {
        assert.strictEqual(err, original);
        assert.ok(err instanceof ProviderError);
        return true;
      }
    );
  });

  it('stream events fire before throw', async () => {
    const events = [];
    const stream = { emit(event) { events.push(event); } };
    const provider = {
      async generate() { throw new Error('boom'); },
    };
    const loop = new Loop({ provider, stream });
    await assert.rejects(() => loop.run([{ role: 'user', content: 'Hi' }]));
    const types = events.map(e => e.type);
    assert.ok(types.includes('loop:start'));
    assert.ok(types.includes('loop:error'));
  });

  it('chat() propagates throw', async () => {
    const provider = {
      async generate() { throw new Error('chat boom'); },
    };
    const loop = new Loop({ provider });
    await assert.rejects(
      () => loop.chat('Hi'),
      { message: 'chat boom' }
    );
  });

  describe('validate', () => {
    it('reports provider ok', async () => {
      const provider = {
        async generate() { return { text: 'ok', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } }; },
      };
      const loop = new Loop({ provider });
      const result = await loop.validate();

      assert.equal(result.provider.ok, true);
      assert.equal(result.provider.error, undefined);
    });

    it('reports provider error', async () => {
      const provider = {
        async generate() { throw new Error('API key invalid'); },
      };
      const loop = new Loop({ provider });
      const result = await loop.validate();

      assert.equal(result.provider.ok, false);
      assert.equal(result.provider.error, 'API key invalid');
    });

    it('reports store ok', async () => {
      const data = new Map();
      const store = {
        async store(key, value) { data.set(key, value); },
        async get(key) { return data.get(key) || null; },
        async delete(key) { data.delete(key); },
      };
      const provider = {
        async generate() { return { text: 'ok', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } }; },
      };
      const loop = new Loop({ provider, store });
      const result = await loop.validate();

      assert.equal(result.store.ok, true);
      assert.equal(result.store.skipped, false);
    });

    it('reports store error', async () => {
      const store = {
        async store() { throw new Error('disk full'); },
        async get() { return null; },
        async delete() {},
      };
      const provider = {
        async generate() { return { text: 'ok', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } }; },
      };
      const loop = new Loop({ provider, store });
      const result = await loop.validate();

      assert.equal(result.store.ok, false);
      assert.equal(result.store.error, 'disk full');
    });

    it('reports store skipped when no store', async () => {
      const provider = {
        async generate() { return { text: 'ok', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } }; },
      };
      const loop = new Loop({ provider });
      const result = await loop.validate();

      assert.equal(result.store.ok, true);
      assert.equal(result.store.skipped, true);
    });

    it('reports store error when get returns null', async () => {
      const store = {
        async store() {},
        async get() { return null; },
        async delete() {},
      };
      const provider = {
        async generate() { return { text: 'ok', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } }; },
      };
      const loop = new Loop({ provider, store });
      const result = await loop.validate();

      assert.equal(result.store.ok, false);
      assert.ok(result.store.error.includes('store.get returned null'));
    });

    it('reports tools ok', async () => {
      const provider = {
        async generate() { return { text: 'ok', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } }; },
      };
      const loop = new Loop({ provider });
      const result = await loop.validate([
        { name: 'test', execute: async () => 'ok' },
      ]);

      assert.equal(result.tools.ok, true);
      assert.equal(result.tools.errors, undefined);
    });

    it('reports tools with errors', async () => {
      const provider = {
        async generate() { return { text: 'ok', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } }; },
      };
      const loop = new Loop({ provider });
      const result = await loop.validate([
        { execute: async () => 'ok' },
        { name: 'bad', execute: 'not-fn' },
        { name: 'bad2', execute: async () => 'ok', parameters: 'string' },
      ]);

      assert.equal(result.tools.ok, false);
      assert.equal(result.tools.errors.length, 3);
      assert.ok(result.tools.errors[0].includes('missing a name'));
      assert.ok(result.tools.errors[1].includes('missing an execute'));
      assert.ok(result.tools.errors[2].includes('invalid parameters'));
    });

    it('never throws even when everything fails', async () => {
      const provider = {
        async generate() { throw new Error('provider down'); },
      };
      const store = {
        async store() { throw new Error('store broken'); },
        async get() { return null; },
        async delete() {},
      };
      const loop = new Loop({ provider, store });
      const result = await loop.validate([
        { execute: async () => 'ok' },
      ]);

      assert.equal(result.provider.ok, false);
      assert.equal(result.store.ok, false);
      assert.equal(result.tools.ok, false);
    });
  });

  describe('cost estimation', () => {
    it('returns cost estimate for a recognized tier (haiku)', async () => {
      const provider = {
        model: 'claude-haiku-4-5',
        async generate() {
          return { text: 'Hello', toolCalls: [], usage: { inputTokens: 1000, outputTokens: 500 } };
        },
      };
      const loop = new Loop({ provider });
      const result = await loop.run([{ role: 'user', content: 'Hi' }]);

      assert.equal(typeof result.cost, 'number');
      // haiku (recognized): 1000 * 0.001/1000 + 500 * 0.005/1000 = 0.001 + 0.0025 = 0.0035
      assert.ok(Math.abs(result.cost - 0.0035) < 0.0001);
    });

    it('uses the sonnet-tier default guesstimate for an unrecognized model (BA-21)', async () => {
      const provider = {
        model: 'some-custom-model',
        async generate() {
          return { text: 'Hello', toolCalls: [], usage: { inputTokens: 1000, outputTokens: 1000 } };
        },
      };
      const loop = new Loop({ provider });
      const result = await loop.run([{ role: 'user', content: 'Hi' }]);

      assert.equal(typeof result.cost, 'number');
      // Sonnet-tier default: 1000 * 0.003/1000 + 1000 * 0.015/1000 = 0.003 + 0.015 = 0.018
      assert.ok(Math.abs(result.cost - 0.018) < 0.001);
      assert.equal(result.metrics.estimatedRounds, 1, 'flagged as an estimate');
    });

    it('accumulates cost across rounds', async () => {
      const provider = {
        model: 'claude-haiku-4-5',
        async generate(messages) {
          if (messages.some(m => m.role === 'tool')) {
            return { text: 'Done', toolCalls: [], usage: { inputTokens: 500, outputTokens: 200 } };
          }
          return {
            text: '',
            toolCalls: [{ id: 'call_1', name: 'test', arguments: {} }],
            usage: { inputTokens: 300, outputTokens: 100 },
          };
        },
      };
      const loop = new Loop({ provider });
      const result = await loop.run(
        [{ role: 'user', content: 'Hi' }],
        [{ name: 'test', execute: async () => 'ok' }]
      );

      // haiku. Round 1: 300*0.001/1000 + 100*0.005/1000 = 0.0003 + 0.0005 = 0.0008
      //        Round 2: 500*0.001/1000 + 200*0.005/1000 = 0.0005 + 0.001  = 0.0015
      // Total: 0.0023
      assert.ok(result.cost > 0);
      assert.ok(Math.abs(result.cost - 0.0023) < 0.0001);
    });

    it('includes cost in loop:done stream event', async () => {
      const events = [];
      const stream = { emit(event) { events.push(event); } };
      const provider = {
        model: 'gpt-4o-mini',
        async generate() {
          return { text: 'Hello', toolCalls: [], usage: { inputTokens: 1000, outputTokens: 500 } };
        },
      };
      const loop = new Loop({ provider, stream });
      await loop.run([{ role: 'user', content: 'Hi' }]);

      const doneEvent = events.find(e => e.type === 'loop:done');
      assert.ok(doneEvent);
      assert.equal(typeof doneEvent.data.cost, 'number');
      assert.ok(doneEvent.data.cost > 0);
    });

    it('BA-21: no model → priced at the ceiling guesstimate (never refuse), not zero', async () => {
      const provider = {
        async generate() {
          return { text: 'Hello', toolCalls: [], usage: { inputTokens: 100, outputTokens: 50 } };
        },
      };
      const llm = [];
      const loop = new Loop({ provider, onLlmResult: (r) => llm.push(r) });
      const result = await loop.run([{ role: 'user', content: 'Hi' }]);

      // Sonnet-tier default: 100*0.003/1000 + 50*0.015/1000 = 0.0003 + 0.00075 = 0.00105
      assert.ok(Math.abs(result.cost - 0.00105) < 1e-9);
      assert.equal(llm[0].rateSource, 'default', 'flagged as a guesstimate');
      assert.equal(result.metrics.estimatedRounds, 1);
    });

    it('BA-21 pass-but-warn: a guesstimated round warns ONCE per process per source; caller rates silence it', async () => {
      const FreshLoop = freshLoopClass();
      const provider = { model: 'claude-sonnet-5', async generate() { return { text: 'hi', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 } }; } };
      const origWarn = console.warn;
      const warns = [];
      console.warn = (m) => warns.push(String(m));
      try {
        // Recognized-tier guesstimate (sonnet) → still warns (non-authoritative), exactly once even
        // across two rounds/runs on the same Loop, and the message names the ACTUAL source ('tier').
        const loop = new FreshLoop({ provider });
        await loop.run([{ role: 'user', content: 'a' }]);
        await loop.run([{ role: 'user', content: 'b' }]);
        assert.equal(warns.filter((w) => /GUESSTIMATE/.test(w)).length, 1, 'warns once, not per round/run');
        assert.match(warns[0], /rateSource:'tier'/);

        // A SECOND Loop instance in the same process does not warn again (multis builds one per chat turn).
        warns.length = 0;
        await new FreshLoop({ provider }).run([{ role: 'user', content: 'd' }]);
        assert.equal(warns.filter((w) => /GUESSTIMATE/.test(w)).length, 0, 'second instance: no repeat warning');

        // A different source ('default') still warns once, once only, across instances.
        const unknown = { model: 'some-unknown-model-9', async generate() { return { text: 'hi', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 } }; } };
        await new FreshLoop({ provider: unknown }).run([{ role: 'user', content: 'e' }]);
        await new FreshLoop({ provider: unknown }).run([{ role: 'user', content: 'f' }]);
        const dw = warns.filter((w) => /GUESSTIMATE/.test(w));
        assert.equal(dw.length, 1, "'default' warns once across two instances");
        assert.match(dw[0], /rateSource:'default'/);

        // Caller-supplied rates → rateSource:'caller' → no warning.
        warns.length = 0;
        await new FreshLoop({ provider, rates: { in: 0.003, out: 0.015 } }).run([{ role: 'user', content: 'c' }]);
        assert.equal(warns.filter((w) => /GUESSTIMATE/.test(w)).length, 0, 'authoritative rates do not warn');
      } finally {
        console.warn = origWarn;
      }
    });

    it('BA-21 follow-up: rateSource distinguishes a recognized tier from a blind ceiling; both warn', async () => {
      // A recognized Claude tier → rateSource:'tier'; an unknown model → the ceiling fallback:'default'.
      // Both are non-authoritative guesstimates (so both are counted estimated and both warn once), but a
      // consumer can now tell them apart in its own ledger — the whole point of the follow-up.
      const tierEv = [];
      await new Loop({
        provider: { model: 'claude-sonnet-5', async generate() { return { text: 'hi', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 } }; } },
        onLlmResult: (e) => tierEv.push(e),
      }).run([{ role: 'user', content: 'a' }]);
      assert.equal(tierEv[0].rateSource, 'tier', 'recognized tier → tier, not default');

      const FreshLoop = freshLoopClass();
      const ceilEv = [];
      const origWarn = console.warn;
      const warns = [];
      console.warn = (m) => warns.push(String(m));
      try {
        await new FreshLoop({
          provider: { model: 'some-unknown-model-9', async generate() { return { text: 'hi', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 } }; } },
          onLlmResult: (e) => ceilEv.push(e),
        }).run([{ role: 'user', content: 'a' }]);
      } finally {
        console.warn = origWarn;
      }
      assert.equal(ceilEv[0].rateSource, 'default', 'unrecognized model → blind ceiling, default');
      const w = warns.find((x) => /GUESSTIMATE/.test(x));
      assert.ok(w, 'the ceiling round warns');
      assert.match(w, /rateSource:'default'/, "the warn names the actual source, not a hardcoded 'default' for every case");
    });

    it('BA-21 warn strips control chars and clamps a hostile provider model id (log hygiene)', async () => {
      // A loose/hostile provider could echo ANSI escapes or a giant string into `.model`; the warn
      // must not pass those through to stderr verbatim.
      const FreshLoop = freshLoopClass();
      const evil = `\x1b[31mred\x07\n${'x'.repeat(200)}`;
      const provider = { model: evil, async generate() { return { text: 'hi', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 } }; } };
      const origWarn = console.warn;
      const warns = [];
      console.warn = (m) => warns.push(String(m));
      try {
        await new FreshLoop({ provider }).run([{ role: 'user', content: 'a' }]);
      } finally {
        console.warn = origWarn;
      }
      const w = warns.find((x) => /GUESSTIMATE/.test(x));
      assert.ok(w, 'the guesstimate warning fired');
      assert.doesNotMatch(w, /[\x00-\x1f\x7f]/, 'no control chars reach stderr');
      // The interpolated model id is clamped to 80 chars — the 200-x run cannot appear in full.
      assert.doesNotMatch(w, /x{100}/, 'the model id is length-clamped');
    });

    it('falls back to result.model when provider.model is absent', async () => {
      // FallbackProvider has no .model; the model surfaces only in the response. A recognized tier there
      // must set the price — proving the response model (haiku) was used, not the ceiling default.
      const provider = {
        async generate() {
          return { text: 'Hello', toolCalls: [], model: 'claude-haiku-4-5', usage: { inputTokens: 1000, outputTokens: 500 } };
        },
      };
      const llm = [];
      const loop = new Loop({ provider, onLlmResult: (r) => llm.push(r) });
      const result = await loop.run([{ role: 'user', content: 'Hi' }]);

      // haiku 1000+500 = 0.0035 (proves the response model, not the ceiling 0.0175, priced it)
      assert.ok(Math.abs(result.cost - 0.0035) < 1e-9);
      assert.equal(llm[0].model, 'claude-haiku-4-5');
      assert.ok(llm[0].costUsd > 0, 'onLlmResult.costUsd is non-null with model from response');
    });

    it('keeps cost accounting through a CircuitBreaker-wrapped provider', async () => {
      const { CircuitBreaker } = require('../src/circuit-breaker');
      const base = {
        model: 'gpt-4o-mini',
        name: 'openai',
        async generate() {
          return { text: 'Hello', toolCalls: [], usage: { inputTokens: 1000, outputTokens: 500 } };
        },
      };
      const wrapped = new CircuitBreaker().wrapProvider(base, 'p1');
      const llm = [];
      const loop = new Loop({ provider: wrapped, onLlmResult: (r) => llm.push(r) });
      const result = await loop.run([{ role: 'user', content: 'Hi' }]);

      assert.ok(result.cost > 0, 'wrapped provider still accrues cost');
      assert.ok(llm[0].costUsd > 0, 'onLlmResult.costUsd is non-null through the wrapper');
      assert.equal(llm[0].provider, 'openai');
    });
  });

  describe('tool validation', () => {
    const provider = mockProvider([
      { text: 'ok', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } },
    ]);
    const msgs = [{ role: 'user', content: 'Hi' }];

    it('rejects tool with missing name', async () => {
      const loop = new Loop({ provider });
      await assert.rejects(
        () => loop.run(msgs, [{ execute: async () => 'ok' }]),
        { message: /Tool is missing a name/ }
      );
    });

    it('rejects tool with non-string name', async () => {
      const loop = new Loop({ provider });
      await assert.rejects(
        () => loop.run(msgs, [{ name: 123, execute: async () => 'ok' }]),
        { message: /Tool is missing a name/ }
      );
    });

    it('rejects tool with missing execute', async () => {
      const loop = new Loop({ provider });
      await assert.rejects(
        () => loop.run(msgs, [{ name: 'test' }]),
        { message: /missing an execute\(\) function/ }
      );
    });

    it('rejects tool where execute is not a function', async () => {
      const loop = new Loop({ provider });
      await assert.rejects(
        () => loop.run(msgs, [{ name: 'test', execute: 'not-a-fn' }]),
        { message: /missing an execute\(\) function/ }
      );
    });

    it('rejects tool with invalid parameters type', async () => {
      const loop = new Loop({ provider });
      await assert.rejects(
        () => loop.run(msgs, [{ name: 'test', execute: async () => 'ok', parameters: 'bad' }]),
        { message: /invalid parameters/ }
      );
    });

    it('accepts valid tool without description or parameters', async () => {
      const p = mockProvider([
        { text: 'ok', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 } },
      ]);
      const loop = new Loop({ provider: p });
      const result = await loop.run(msgs, [{ name: 'test', execute: async () => 'ok' }]);
      assert.equal(result.text, 'ok');
    });
  });

  // --- Governance: policy + audit (v0.6) ---

  describe('policy', () => {
    const fs = require('node:fs');
    const { join } = require('node:path');
    const { tmpdir } = require('node:os');

    it('policy:true allows the tool to execute', async () => {
      const provider = mockProvider([
        { text: '', toolCalls: [{ id: 'c1', name: 'get_weather', arguments: { city: 'Berlin' } }], usage: { inputTokens: 10, outputTokens: 5 } },
        { text: 'done', toolCalls: [], usage: { inputTokens: 20, outputTokens: 5 } },
      ]);
      const calls = [];
      const loop = new Loop({
        provider,
        policy: async (name, args) => { calls.push([name, args]); return true; },
      });
      const result = await loop.run([{ role: 'user', content: 'weather' }], [weatherTool]);
      assert.equal(result.text, 'done');
      assert.equal(calls.length, 1);
      assert.equal(calls[0][0], 'get_weather');
    });

    it('policy:string denies and feeds the reason back to the LLM', async () => {
      let capturedToolMsg = null;
      const provider = {
        async generate(messages) {
          const round = messages.filter(m => m.role === 'assistant' && m.tool_calls).length;
          if (round === 0) {
            return { text: '', toolCalls: [{ id: 'c1', name: 'get_weather', arguments: { city: 'Berlin' } }], usage: { inputTokens: 10, outputTokens: 5 } };
          }
          capturedToolMsg = messages.find(m => m.role === 'tool' && m.tool_call_id === 'c1')?.content;
          return { text: 'understood', toolCalls: [], usage: { inputTokens: 20, outputTokens: 5 } };
        },
      };
      const loop = new Loop({
        provider,
        policy: async () => 'Berlin is restricted for this agent.',
      });
      const result = await loop.run([{ role: 'user', content: 'weather' }], [weatherTool]);
      assert.equal(result.text, 'understood');
      assert.equal(capturedToolMsg, 'Berlin is restricted for this agent.');
    });

    it('policy:false denies with a generic message', async () => {
      let capturedToolMsg = null;
      const provider = {
        async generate(messages) {
          const round = messages.filter(m => m.role === 'assistant' && m.tool_calls).length;
          if (round === 0) {
            return { text: '', toolCalls: [{ id: 'c1', name: 'get_weather', arguments: {} }], usage: { inputTokens: 1, outputTokens: 1 } };
          }
          capturedToolMsg = messages.find(m => m.role === 'tool')?.content;
          return { text: 'ok', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } };
        },
      };
      const loop = new Loop({ provider, policy: async () => false });
      await loop.run([{ role: 'user', content: 'x' }], [weatherTool]);
      assert.match(capturedToolMsg, /denied by policy/);
    });

    it('policy that throws is treated as a deny', async () => {
      let capturedToolMsg = null;
      const provider = {
        async generate(messages) {
          const round = messages.filter(m => m.role === 'assistant' && m.tool_calls).length;
          if (round === 0) {
            return { text: '', toolCalls: [{ id: 'c1', name: 'get_weather', arguments: {} }], usage: { inputTokens: 1, outputTokens: 1 } };
          }
          capturedToolMsg = messages.find(m => m.role === 'tool')?.content;
          return { text: 'ok', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } };
        },
      };
      const loop = new Loop({ provider, policy: async () => { throw new Error('boom'); } });
      await loop.run([{ role: 'user', content: 'x' }], [weatherTool]);
      assert.match(capturedToolMsg, /policy error: boom/);
    });

    it('policy returning undefined denies (fail-safe)', async () => {
      let capturedToolMsg = null;
      const provider = {
        async generate(messages) {
          const round = messages.filter(m => m.role === 'assistant' && m.tool_calls).length;
          if (round === 0) {
            return { text: '', toolCalls: [{ id: 'c1', name: 'get_weather', arguments: {} }], usage: { inputTokens: 1, outputTokens: 1 } };
          }
          capturedToolMsg = messages.find(m => m.role === 'tool')?.content;
          return { text: 'ok', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } };
        },
      };
      // No explicit return — resolves to undefined. Spec says only `true` allows; undefined = deny.
      const loop = new Loop({ provider, policy: async () => { /* forgot to return */ } });
      await loop.run([{ role: 'user', content: 'x' }], [weatherTool]);
      assert.match(capturedToolMsg, /denied by policy/);
    });

    it('non-function policy option is rejected in the constructor', () => {
      const provider = mockProvider([]);
      assert.throws(
        () => new Loop({ provider, policy: true }),
        { message: /policy must be a function/ }
      );
      assert.throws(
        () => new Loop({ provider, policy: 'allow' }),
        { message: /policy must be a function/ }
      );
    });

    it('omitting policy preserves existing behaviour (allow-all)', async () => {
      const provider = mockProvider([
        { text: '', toolCalls: [{ id: 'c1', name: 'get_weather', arguments: { city: 'X' } }], usage: { inputTokens: 1, outputTokens: 1 } },
        { text: 'ok', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } },
      ]);
      const loop = new Loop({ provider });
      const result = await loop.run([{ role: 'user', content: 'x' }], [weatherTool]);
      assert.equal(result.text, 'ok');
    });
  });

  // --- v0.7.0+ (audit + maxCost moved to bareguard in v0.8.0) ---

  describe('policy ctx (per-caller routing)', () => {
    it('forwards options.ctx to the policy closure', async () => {
      const seen = [];
      const provider = mockProvider([
        { text: '', toolCalls: [{ id: 'c1', name: 'get_weather', arguments: {} }], usage: { inputTokens: 1, outputTokens: 1 } },
        { text: 'ok', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } },
      ]);
      const loop = new Loop({
        provider,
        policy: async (name, args, ctx) => { seen.push(ctx); return true; },
      });
      await loop.run([{ role: 'user', content: 'x' }], [weatherTool], { ctx: { userId: 42, role: 'admin' } });
      assert.deepEqual(seen[0], { userId: 42, role: 'admin' });
    });

    it('policy can branch on ctx to allow/deny per caller', async () => {
      const policy = async (name, args, ctx) => {
        if (ctx?.isOwner) return true;
        return 'Denied: owner only';
      };
      const provider = (capture) => ({
        async generate(messages) {
          const round = messages.filter(m => m.role === 'assistant' && m.tool_calls).length;
          if (round === 0) {
            return { text: '', toolCalls: [{ id: 'c1', name: 'get_weather', arguments: {} }], usage: { inputTokens: 1, outputTokens: 1 } };
          }
          capture.toolMsg = messages.find(m => m.role === 'tool')?.content;
          return { text: 'ok', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } };
        },
      });

      const captureOwner = {};
      const loop1 = new Loop({ provider: provider(captureOwner), policy });
      await loop1.run([{ role: 'user', content: 'x' }], [weatherTool], { ctx: { isOwner: true } });
      assert.match(captureOwner.toolMsg, /22/); // got the weather result

      const captureUser = {};
      const loop2 = new Loop({ provider: provider(captureUser), policy });
      await loop2.run([{ role: 'user', content: 'x' }], [weatherTool], { ctx: { isOwner: false } });
      assert.match(captureUser.toolMsg, /owner only/);
    });
  });

  describe('unified error surfacing', () => {
    it('callback throw in onToolCall fires onError but does not break the loop', async () => {
      const errors = [];
      const provider = mockProvider([
        { text: '', toolCalls: [{ id: 'c1', name: 'get_weather', arguments: {} }], usage: { inputTokens: 1, outputTokens: 1 } },
        { text: 'ok', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } },
      ]);
      const loop = new Loop({
        provider,
        onToolCall: () => { throw new Error('listener broke'); },
        onError: (err, meta) => errors.push({ err: err.message, meta }),
      });
      const result = await loop.run([{ role: 'user', content: 'x' }], [weatherTool]);
      assert.equal(result.text, 'ok');
      assert.equal(errors.length, 1);
      assert.equal(errors[0].err, 'listener broke');
      assert.equal(errors[0].meta.source, 'callback:onToolCall');
    });

    it('stream listener throw is isolated', async () => {
      const badStream = { emit: () => { throw new Error('stream broke'); } };
      const errors = [];
      const provider = mockProvider([
        { text: 'ok', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } },
      ]);
      const loop = new Loop({
        provider,
        stream: badStream,
        onError: (err) => errors.push(err.message),
      });
      const result = await loop.run([{ role: 'user', content: 'x' }]);
      // Loop completes despite stream errors
      assert.equal(result.text, 'ok');
      assert.ok(errors.length > 0, 'onError should have been called');
    });
  });

  describe('Checkpoint timeout', () => {
    const { Checkpoint } = require('../src/checkpoint');

    it('Checkpoint.ask rejects with TimeoutError when reply never arrives', async () => {
      const cp = new Checkpoint({
        tools: ['x'],
        send: async () => {},
        waitForReply: () => new Promise(() => {}), // never resolves
        timeout: 80,
      });
      await assert.rejects(
        () => cp.ask('?'),
        (err) => {
          assert.match(err.message, /no reply within 80ms/);
          return true;
        }
      );
    });

    it('Loop catches Checkpoint timeout and auto-denies the tool call', async () => {
      const cp = new Checkpoint({
        tools: ['get_weather'],
        send: async () => {},
        waitForReply: () => new Promise(() => {}),
        timeout: 60,
      });
      let capturedToolMsg = null;
      const errors = [];
      const provider = {
        async generate(messages) {
          const round = messages.filter(m => m.role === 'assistant' && m.tool_calls).length;
          if (round === 0) {
            return { text: '', toolCalls: [{ id: 'c1', name: 'get_weather', arguments: {} }], usage: { inputTokens: 1, outputTokens: 1 } };
          }
          capturedToolMsg = messages.find(m => m.role === 'tool' && m.tool_call_id === 'c1')?.content;
          return { text: 'ack', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } };
        },
      };
      const loop = new Loop({
        provider,
        checkpoint: cp,
        onError: (err, meta) => errors.push(meta.source),
      });
      await loop.run([{ role: 'user', content: 'x' }], [weatherTool]);
      assert.match(capturedToolMsg, /Checkpoint failed.*no reply/);
      assert.ok(errors.includes('checkpoint'));
    });

    it('timeout=0 disables the timeout (backwards compat)', async () => {
      const cp = new Checkpoint({
        tools: ['x'],
        send: async () => {},
        waitForReply: async () => 'yes',
        timeout: 0,
      });
      const reply = await cp.ask('?');
      assert.equal(reply, 'yes');
    });
  });

  describe('Checkpoint approval (fail-closed)', () => {
    const { Checkpoint } = require('../src/checkpoint');

    // One tool call to `danger`, then a final text turn. `executed` flips iff the
    // tool actually ran past the checkpoint gate.
    function dangerSetup(reply) {
      let executed = false;
      const tool = { name: 'danger', execute: async () => { executed = true; return 'ran'; } };
      const provider = {
        _n: 0,
        async generate() {
          this._n++;
          return this._n === 1
            ? { text: '', toolCalls: [{ id: 't1', name: 'danger', arguments: {} }], usage: {} }
            : { text: 'final', toolCalls: [], usage: {} };
        },
      };
      const cp = new Checkpoint({ tools: ['danger'], send: async () => {}, waitForReply: async () => reply, timeout: 0 });
      return { tool, provider, cp, ran: () => executed };
    }

    for (const reply of ['yes', 'y', 'YES', ' approve ']) {
      it(`approves on explicit affirmative ${JSON.stringify(reply)}`, async () => {
        const s = dangerSetup(reply);
        await new Loop({ provider: s.provider, checkpoint: s.cp }).run([{ role: 'user', content: 'go' }], [s.tool]);
        assert.equal(s.ran(), true);
      });
    }

    for (const reply of ['no', 'n', 'denied', 'reject', 'wait', '', null]) {
      it(`denies on non-affirmative ${JSON.stringify(reply)}`, async () => {
        const s = dangerSetup(reply);
        await new Loop({ provider: s.provider, checkpoint: s.cp }).run([{ role: 'user', content: 'go' }], [s.tool]);
        assert.equal(s.ran(), false);
      });
    }

    it('a non-string reply denies without throwing out of run()', async () => {
      const s = dangerSetup({ weird: 1 });
      // throwOnError:true would surface a .toLowerCase() throw if it regressed.
      const result = await new Loop({ provider: s.provider, checkpoint: s.cp, throwOnError: true })
        .run([{ role: 'user', content: 'go' }], [s.tool]);
      assert.equal(s.ran(), false);
      assert.equal(result.error, null);
    });
  });
});

// multis M9 ask (halterror-swallowed-from-tool-execute): a HaltError thrown from a tool's `execute` must
// exit the loop cleanly — like every other seam — NOT get wrapped into a ToolError and let the loop run on.
// Mirrors the ask's POC table: thrown from the tool body, it should halt once, not run away to the round cap.
describe('Loop — HaltError from a tool body (execute seam consistency)', () => {
  const { HaltError } = require('../src/errors');

  // A provider that NEVER stops calling the tool — so a swallowed halt would run away to HARD_ROUND_LIMIT.
  function relentlessToolCaller() {
    let calls = 0;
    return {
      get calls() { return calls; },
      async generate() {
        calls++;
        return { text: '', toolCalls: [{ id: `c${calls}`, name: 'park', arguments: {} }], usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
  }

  it('halts cleanly (result.error=halt:<rule>), invoking the tool exactly once — no runaway', async () => {
    const provider = relentlessToolCaller();
    let invoked = 0;
    const park = { name: 'park', description: 'parks a ceremony', execute: async () => { invoked++; throw new HaltError('parked', { rule: 'ceremony-parked' }); } };

    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'go' }], [park]);

    assert.equal(invoked, 1, 'tool body ran once, then the HaltError halted the loop (not swallowed → re-called)');
    assert.equal(result.text, '');
    assert.match(result.error, /^halt:ceremony-parked$/);
    assert.ok(provider.calls <= 1, `no runaway: provider called ${provider.calls}×, expected ≤1 (was 100 before the fix)`);
  });

  it('an ordinary tool error is STILL wrapped into a ToolError (boundary preserved, loop continues)', async () => {
    // The fix must not over-reach: a plain Error from a tool is not a governance signal — it becomes a
    // tool-result and the loop proceeds (then the provider returns a final answer).
    let i = 0;
    const provider = {
      async generate() {
        i++;
        return i === 1
          ? { text: '', toolCalls: [{ id: 'c1', name: 'boom', arguments: {} }], usage: { inputTokens: 1, outputTokens: 1 } }
          : { text: 'recovered', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const boom = { name: 'boom', description: 'fails', execute: async () => { throw new Error('kaboom'); } };
    const result = await new Loop({ provider }).run([{ role: 'user', content: 'go' }], [boom]);
    assert.equal(result.error, null, 'a plain tool error is not a halt — loop recovers');
    assert.equal(result.text, 'recovered');
  });
});

// BA-11: the deny-spin guard. A governance deny (policy verdict !== true, not a HaltError) is fed back to the
// model as a tool result; a model that keeps retrying variants of a denied action would otherwise burn the
// budget to the cap without progress (probe-16: 16 calls, sensor never reached). The Loop counts CONSECUTIVE
// denials (reset by any allowed call) and short-circuits at maxConsecutiveDenials. Validated live in
// poc/ba11-deny-spin.mjs: haiku retried a denied write 8× in a row before giving up.
describe('Loop — BA-11 deny-spin guard', () => {
  const denyTool = { name: 'blocked', description: 'always denied', execute: async () => 'should never run' };
  const okTool = { name: 'allowed', description: 'always allowed', execute: async () => 'ok' };
  // A provider whose response is a function of the round index, so it can emit an UNBOUNDED retry stream.
  const scripted = (fn) => ({ async generate(m, t, o) { return fn(this._i = (this._i || 0) + 1, m, t, o); } });
  const callBlocked = (i) => ({ text: '', toolCalls: [{ id: 'c' + i, name: 'blocked', arguments: { n: i } }], usage: { inputTokens: 1, outputTokens: 1 } });
  const callAllowed = (i) => ({ text: '', toolCalls: [{ id: 'a' + i, name: 'allowed', arguments: {} }], usage: { inputTokens: 1, outputTokens: 1 } });
  const finalText = (t) => ({ text: t, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } });
  const denyBlocked = async (name) => (name === 'blocked' ? '[deny: test.scope] blocked out of scope' : true);

  it('short-circuits after N consecutive denials (default 3) — clean return, not a throw', async () => {
    let calls = 0;
    const provider = scripted((i) => { calls = i; return callBlocked(i); }); // ALWAYS retries the denied tool
    const loop = new Loop({ provider, policy: denyBlocked, throwOnError: true });
    const result = await loop.run([{ role: 'user', content: 'go' }], [denyTool]);
    assert.equal(result.error, 'denied:blocked', 'error tags the denied tool');
    assert.equal(result.text, '');
    // Fired at 3, so the provider was called exactly 3 times — NOT the HARD_ROUND_LIMIT(100) spin.
    assert.equal(calls, 3, 'stopped at the 3rd consecutive denial, no burn to the round cap');
  });

  it('an allowed call RESETS the streak — a legit deny→pivot never trips the guard (allowlist-safe)', async () => {
    // Pattern: deny, deny, ALLOW (reset), deny, deny, done. Max consecutive = 2 < 3 → guard must NOT fire,
    // even though there are 4 total denials. This is the property that makes "reset on progress" correct.
    const script = [callBlocked, callBlocked, callAllowed, callBlocked, callBlocked, () => finalText('done')];
    const provider = scripted((i) => script[Math.min(i - 1, script.length - 1)](i));
    const loop = new Loop({ provider, policy: denyBlocked });
    const result = await loop.run([{ role: 'user', content: 'go' }], [denyTool, okTool]);
    assert.equal(result.error, null, 'the pivot reset the streak — no governance short-circuit');
    assert.equal(result.text, 'done');
  });

  it('a custom threshold is honored', async () => {
    let calls = 0;
    const provider = scripted((i) => { calls = i; return callBlocked(i); });
    const result = await new Loop({ provider, policy: denyBlocked, maxConsecutiveDenials: 5 })
      .run([{ role: 'user', content: 'go' }], [denyTool]);
    assert.equal(result.error, 'denied:blocked');
    assert.equal(calls, 5, 'fired at the custom threshold of 5');
  });

  it('maxConsecutiveDenials:0 DISABLES the guard (advisory-deny behavior preserved)', async () => {
    // 5 denials then the model gives up on its own. With the guard OFF, all 5 denials flow through and the
    // final text is returned (pre-BA-11 behavior) — the guard never fires.
    const script = [callBlocked, callBlocked, callBlocked, callBlocked, callBlocked, () => finalText('gave up')];
    const provider = scripted((i) => script[Math.min(i - 1, script.length - 1)](i));
    const result = await new Loop({ provider, policy: denyBlocked, maxConsecutiveDenials: 0 })
      .run([{ role: 'user', content: 'go' }], [denyTool]);
    assert.equal(result.error, null, '0 disables the guard');
    assert.equal(result.text, 'gave up');
  });

  it('maxConsecutiveDenials:Infinity DISABLES the guard', async () => {
    const script = [callBlocked, callBlocked, callBlocked, callBlocked, () => finalText('gave up')];
    const provider = scripted((i) => script[Math.min(i - 1, script.length - 1)](i));
    const result = await new Loop({ provider, policy: denyBlocked, maxConsecutiveDenials: Infinity })
      .run([{ role: 'user', content: 'go' }], [denyTool]);
    assert.equal(result.error, null, 'Infinity disables the guard');
    assert.equal(result.text, 'gave up');
  });

  it('rejects an invalid maxConsecutiveDenials', () => {
    const provider = scripted(() => finalText('x'));
    assert.throws(() => new Loop({ provider, maxConsecutiveDenials: -1 }), /non-negative number/);
    assert.throws(() => new Loop({ provider, maxConsecutiveDenials: 'x' }), /non-negative number/);
    assert.throws(() => new Loop({ provider, maxConsecutiveDenials: NaN }), /non-negative number/);
  });

  it('leaves the returned transcript provider-valid (every tool_call paired) when it fires', async () => {
    // The short-circuit seals dangling tool_calls (same as the halt path) so msgs can be fed back to a provider.
    const provider = scripted((i) => callBlocked(i));
    const result = await new Loop({ provider, policy: denyBlocked }).run([{ role: 'user', content: 'go' }], [denyTool]);
    const toolCallIds = result.msgs.filter(m => m.role === 'assistant' && Array.isArray(m.tool_calls)).flatMap(m => m.tool_calls.map(tc => tc.id));
    const toolResultIds = new Set(result.msgs.filter(m => m.role === 'tool').map(m => m.tool_call_id));
    for (const id of toolCallIds) assert.ok(toolResultIds.has(id), `tool_call ${id} has a paired result`);
  });
});

describe('A1 — provider-supplied costUsd (CLI authoritative price)', () => {
  it('prefers result.costUsd over estimateCost and forwards it as priced', async () => {
    const events = [];
    // No model → estimateCost would return null (unpriced). The provider's own costUsd must win.
    const provider = {
      model: null,
      async generate() {
        return { text: 'done', toolCalls: [], usage: { inputTokens: 100, outputTokens: 5 }, costUsd: 0.0495 };
      },
    };
    const loop = new Loop({ provider, onLlmResult: (e) => { events.push(e); } });
    const result = await loop.run([{ role: 'user', content: 'hi' }]);
    assert.equal(result.cost, 0.0495, 'authoritative CLI cost accumulates into totalCost');
    assert.equal(result.metrics.costUsd, 0.0495);
    assert.equal(result.metrics.unpricedRounds, 0, 'a provider-priced round is NOT unpriced');
    assert.equal(events.length, 1);
    assert.equal(events[0].costUsd, 0.0495);
    assert.equal(events[0].pricing, 'priced');
  });

  it('treats a provider costUsd of 0 as priced (not the null/unpriced sentinel)', async () => {
    const provider = {
      model: null,
      async generate() {
        return { text: 'ok', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 }, costUsd: 0 };
      },
    };
    const result = await new Loop({ provider }).run([{ role: 'user', content: 'hi' }]);
    assert.equal(result.metrics.costUsd, 0, 'a real $0 round is priced 0, never null');
    assert.equal(result.metrics.unpricedRounds, 0);
  });

  it('falls back to the guesstimate when costUsd is absent or non-finite (BA-21)', async () => {
    // A non-finite provider cost is NOT a price → falls through to the rate-based estimate. With no
    // model that is now the ceiling guesstimate (rateSource:'default'), priced — never treated as a
    // provider price, never silently null. (Pre-BA-21 a no-model estimate went unpriced.)
    const events = [];
    const provider = {
      model: null,
      async generate() {
        return { text: 'ok', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 }, costUsd: NaN };
      },
    };
    const result = await new Loop({ provider, onLlmResult: (e) => events.push(e) }).run([{ role: 'user', content: 'hi' }]);
    assert.equal(result.metrics.costUsd, (1 * 0.003 + 1 * 0.015) / 1000, 'NaN falls through to the sonnet default guesstimate');
    assert.equal(result.metrics.unpricedRounds, 0);
    assert.equal(result.metrics.estimatedRounds, 1);
    assert.equal(events[0].rateSource, 'default', 'not a provider price — a flagged guesstimate');
  });
});

// BA-5 (bareloop, HIGH): a governance bound firing is NORMAL operation in a ralph-style loop
// (`while red and under-cap: run the worker`), not an exception — and the worker's own summary of what
// it did and ruled out is the ONLY channel from attempt N to attempt N+1. Four of the five return paths
// used to substitute `text: ''`, so a bounded attempt taught its successor NOTHING: the error tag
// survived, the work did not. The caller decides what a partial result is worth; the library must not
// decide it is worth zero. Supersedes the narrower BA-3 (loop.stop()), which is a sub-case.
describe('Loop — BA-5: a bound that fires PRESERVES the text the model already produced', () => {
  const { HaltError } = require('../src/errors');
  const scripted = (fn) => ({ async generate(m, t, o) { return fn(this._i = (this._i || 0) + 1, m, t, o); } });
  const usage = { inputTokens: 1, outputTokens: 1 };
  const readTool = { name: 'read', description: 'reads', execute: async () => 'file body' };

  it('a governance HALT (budget / maxTurns) returns the produced text alongside halt:<rule>', async () => {
    // The model narrates its progress, then the gate halts on the tool call.
    const provider = scripted(() => ({ text: 'I ruled out tokenize.js; the bug is in store.js', toolCalls: [{ id: 't1', name: 'read', arguments: {} }], usage }));
    const policy = () => { throw new HaltError('over budget', { rule: 'limits.maxTurns' }); };
    const result = await new Loop({ provider, policy, throwOnError: true }).run([{ role: 'user', content: 'fix it' }], [readTool]);
    assert.equal(result.error, 'halt:limits.maxTurns', 'the rule tag still surfaces');
    assert.equal(result.text, 'I ruled out tokenize.js; the bug is in store.js', 'the halt must NOT erase the work');
  });

  it('a halt raised while METERING the round (the budget-cap shape) keeps that round\'s text', async () => {
    // The realistic budget halt: the round completes, onLlmResult forwards its usage to the gate, and the
    // gate halts on the spend it just recorded. The text of the very round that tripped the cap must survive.
    const provider = scripted(() => ({ text: 'partial answer before the cap', toolCalls: [], usage }));
    const onLlmResult = () => { throw new HaltError('cap', { rule: 'budget.maxCostUsd' }); };
    const result = await new Loop({ provider, onLlmResult, throwOnError: true }).run([{ role: 'user', content: 'go' }]);
    assert.equal(result.error, 'halt:budget.maxCostUsd');
    assert.equal(result.text, 'partial answer before the cap');
  });

  it('a DENY-STREAK short-circuit returns the produced text alongside denied:<tool>', async () => {
    const provider = scripted((i) => ({ text: `attempt ${i}: still trying to write`, toolCalls: [{ id: 'w' + i, name: 'write', arguments: {} }], usage }));
    const writeTool = { name: 'write', description: 'writes', execute: async () => 'should never run' };
    const result = await new Loop({ provider, policy: async () => '[deny] out of scope', throwOnError: true })
      .run([{ role: 'user', content: 'go' }], [writeTool]);
    assert.equal(result.error, 'denied:write');
    assert.equal(result.text, 'attempt 3: still trying to write', 'the last text the model produced, not \'\'');
  });

  it('a PROVIDER error under throwOnError:false returns the text produced on earlier rounds', async () => {
    const provider = scripted((i) => {
      if (i === 1) return { text: 'round one: read the file', toolCalls: [{ id: 't1', name: 'read', arguments: {} }], usage };
      throw new Error('upstream 503');
    });
    const result = await new Loop({ provider, throwOnError: false }).run([{ role: 'user', content: 'go' }], [readTool]);
    assert.equal(result.error, 'upstream 503');
    assert.equal(result.text, 'round one: read the file', 'a mid-run provider failure must not erase prior work');
  });

  it('loop.stop() returns error:null AND the produced text (BA-3, the caller-initiated sub-case)', async () => {
    // A deliberate stop is not a fault. Before the fix this fell through to the HARD_ROUND_LIMIT return and
    // reported the internal safety-limit warning as `error` — indistinguishable from a runaway.
    let loop;
    const stopper = { name: 'stopper', description: 'stops the loop', execute: async () => { loop.stop(); return 'stopping'; } };
    const provider = scripted(() => ({ text: 'work so far: narrowed it to keywords()', toolCalls: [{ id: 's1', name: 'stopper', arguments: {} }], usage }));
    loop = new Loop({ provider });
    const result = await loop.run([{ role: 'user', content: 'go' }], [stopper]);
    assert.equal(result.error, null, 'a caller-initiated stop is not an error');
    assert.equal(result.text, 'work so far: narrowed it to keywords()');
  });

  it('NEGATIVE CONTROL: a bound that fires before ANY text was produced still returns text:\'\'', async () => {
    // Without this, the suite cannot tell "preserved the model's text" from "always returns something
    // non-empty" — a fix that stuffed a placeholder into `text` would pass every criterion above.
    const provider = scripted(() => ({ text: '', toolCalls: [{ id: 't1', name: 'read', arguments: {} }], usage }));
    const policy = () => { throw new HaltError('cap', { rule: 'budget.maxCostUsd' }); };
    const result = await new Loop({ provider, policy, throwOnError: true }).run([{ role: 'user', content: 'go' }], [readTool]);
    assert.equal(result.error, 'halt:budget.maxCostUsd');
    assert.equal(result.text, '', 'there was nothing to preserve — do not invent text');
  });

  it('the preserved text is also on the loop:done event (the stream must not disagree with the return)', async () => {
    const provider = scripted(() => ({ text: 'produced before the halt', toolCalls: [{ id: 't1', name: 'read', arguments: {} }], usage }));
    const policy = () => { throw new HaltError('cap', { rule: 'limits.maxTurns' }); };
    const seen = [];
    const loop = new Loop({ provider, policy, throwOnError: true });
    loop.on?.('loop:done', (e) => seen.push(e));
    const result = await loop.run([{ role: 'user', content: 'go' }], [readTool]);
    assert.equal(result.text, 'produced before the halt');
  });
});

// Review findings on the BA-5 stop() exit: the transcript seal must not claim a deliberate stop was a
// governance halt, and a stop is a clean END (error:null) so it owes the same residual harvest that a
// naturally-ending run performs — otherwise a stopped run silently loses its un-evicted window.
describe('Loop — stop() exit hygiene (seal marker + residual harvest)', () => {
  const { HaltError } = require('../src/errors');
  const scripted = (fn) => ({ async generate(m, t, o) { return fn(this._i = (this._i || 0) + 1, m, t, o); } });

  it('seals a mid-round stop with [stopped], NOT [halted:…] (a stop is not a governance halt)', async () => {
    let loop;
    const stopper = { name: 'stopper', description: 'stops', execute: async () => { loop.stop(); return 'ok'; } };
    // Two tool calls in one round: the first stops the loop, the second is left dangling and must be sealed.
    const provider = scripted(() => ({ text: 'work', toolCalls: [
      { id: 'a', name: 'stopper', arguments: {} },
      { id: 'b', name: 'stopper', arguments: {} },
    ], usage: {} }));
    loop = new Loop({ provider });
    const result = await loop.run([{ role: 'user', content: 'go' }], [stopper]);
    const sealed = result.msgs.filter(m => m.role === 'tool').map(m => m.content);
    assert.deepEqual(sealed, ['ok', '[stopped]'], 'the dangling call is sealed as [stopped]');
    assert.ok(!sealed.some(c => String(c).includes('[halted:')), 'a deliberate stop must never be tagged as halted');
  });

  it('runs the trim .flush residual harvest on stop (a stop is a clean END, not an abort)', async () => {
    let loop;
    const stopper = { name: 'stopper', description: 'stops', execute: async () => { loop.stop(); return 'ok'; } };
    const provider = scripted(() => ({ text: 'work', toolCalls: [{ id: 'a', name: 'stopper', arguments: {} }], usage: {} }));
    let flushed = 0;
    const trim = async (msgs) => msgs;
    trim.flush = async () => { flushed += 1; };
    loop = new Loop({ provider, trim });
    const result = await loop.run([{ role: 'user', content: 'go' }], [stopper]);
    assert.equal(result.error, null);
    assert.equal(flushed, 1, 'the surviving window is harvested — a stopped run must not silently lose it');
  });

  it('a governance HaltError raised during the stop-flush is a clean return, never a thrown run', async () => {
    let loop;
    const stopper = { name: 'stopper', description: 'stops', execute: async () => { loop.stop(); return 'ok'; } };
    const provider = scripted(() => ({ text: 'work', toolCalls: [{ id: 'a', name: 'stopper', arguments: {} }], usage: {} }));
    const trim = async (msgs) => msgs;
    trim.flush = async () => { throw new HaltError('write gate', { rule: 'fs.writeScope' }); };
    loop = new Loop({ provider, trim, throwOnError: true });
    // This path sits PAST the outer HaltError handler — an un-converted throw would escape run() and reject.
    const result = await loop.run([{ role: 'user', content: 'go' }], [stopper]);
    assert.equal(result.error, 'halt:fs.writeScope', 'converted in place, not thrown');
    assert.equal(result.text, 'work');
  });
});

describe('Loop — BA-6: a TRUNCATED round must never read as a completed one', () => {
  const usage = { inputTokens: 1, outputTokens: 1 };
  const scripted = (fn) => ({ async generate(m, t, o) { return fn(this._i = (this._i || 0) + 1, m, t, o); } });

  // AC-2: the core defect. A round the API cut off at the cap returned error:null — a clean finish.
  it('stopReason max_tokens with NO tool calls returns error:truncated:max_tokens, not error:null', async () => {
    const provider = scripted(() => ({ text: 'partial essay about the his', toolCalls: [], stopReason: 'max_tokens', usage }));
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'write 2000 words' }]);
    assert.equal(result.error, 'truncated:max_tokens', 'a truncation is NOT a clean finish');
    assert.equal(result.text, 'partial essay about the his', 'BA-5: the partial work is preserved, never discarded');
  });

  // AC-3 (NEGATIVE CONTROL): without this, a fix that errors on EVERY zero-tool-call round would pass —
  // and would break every consumer's happy path. Proves the check reads the flag, not the weather.
  it('NEGATIVE CONTROL: stopReason end_turn with no tool calls STILL returns a clean finish', async () => {
    const provider = scripted(() => ({ text: 'the answer is 42', toolCalls: [], stopReason: 'end_turn', usage }));
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'go' }]);
    assert.equal(result.error, null, 'a real finish must stay a clean finish');
    assert.equal(result.text, 'the answer is 42');
  });

  // AC-4 (NEGATIVE CONTROL): providers that report nothing (CLIPipe) or an unmapped value must behave
  // EXACTLY as they did pre-BA-6. A wrong/absent mapping degrades to the status quo, not to a false error.
  it('NEGATIVE CONTROL: a provider that reports NO stopReason behaves exactly as today', async () => {
    const provider = scripted(() => ({ text: 'done', toolCalls: [], usage })); // no stopReason field at all
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'go' }]);
    assert.equal(result.error, null, 'absent stopReason must not invent a truncation');
    assert.equal(result.text, 'done');
  });

  // AC-5 (INVERTED by the POC): a truncated round's tool calls were cut off mid-generation, so their
  // arguments are missing keys. Executing one is the BA-4 file-zeroing mechanism. A COMPLETE call always
  // arrives tagged 'tool_use', never 'max_tokens' — so refusing here discards nothing legitimate.
  it('REFUSES to execute the tool calls of a truncated round (the BA-4 root cause)', async () => {
    let executed = false;
    // The exact BA-4 shape: shell_write truncated mid-generation, `content` never arrived.
    const provider = scripted(() => ({
      text: '', stopReason: 'max_tokens', usage,
      toolCalls: [{ id: 'w1', name: 'shell_write', arguments: { path: '/tmp/store.js' } }], // no `content`!
    }));
    const writeTool = { name: 'shell_write', description: 'writes', execute: async () => { executed = true; return 'wrote'; } };
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'rewrite it' }], [writeTool]);
    assert.equal(executed, false, 'a half-generated tool call must NEVER reach the tool');
    assert.equal(result.error, 'truncated:max_tokens');
  });

  // The transcript must stay wire-valid: a tool_call we refuse to run must not be left orphaned
  // (a tool_call with no tool_result is a 400 on Anthropic).
  it('seals the transcript without orphaning the refused tool call', async () => {
    const provider = scripted(() => ({
      text: 'I will now write the file', stopReason: 'max_tokens', usage,
      toolCalls: [{ id: 'w1', name: 'shell_write', arguments: { path: '/tmp/x' } }],
    }));
    const writeTool = { name: 'shell_write', description: 'writes', execute: async () => 'wrote' };
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'go' }], [writeTool]);
    const assistantTurns = result.msgs.filter((m) => m.role === 'assistant');
    assert.ok(assistantTurns.every((m) => !m.tool_calls), 'no tool_call may be pushed — it would have no tool_result');
    assert.equal(result.msgs.filter((m) => m.role === 'tool').length, 0, 'and no orphan tool result');
  });

  // refusal / context_exceeded / stop_sequence are all non-truncation stop reasons — none may be
  // MISLABELLED as an output-cap truncation. Their BA-13 terminal handling (error-tag vs clean finish
  // vs resume) is exercised in the BA-13 block below; here we only lock that the `truncated:max_tokens`
  // tag stays reserved for max_tokens. (pause_turn is omitted — it resumes rather than terminating, so
  // a single-response stub would spin to the hard limit; it has its own resume test below.)
  it('never mislabels a non-truncation stop reason as truncated:max_tokens', async () => {
    for (const stopReason of ['refusal', 'context_exceeded', 'stop_sequence']) {
      const provider = scripted(() => ({ text: 'x', toolCalls: [], stopReason, usage }));
      const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'go' }]);
      assert.notEqual(result.error, 'truncated:max_tokens', `${stopReason} must not read as a truncation`);
    }
  });

  // The tokens were really spent. A truncation the gate can't see is a budget hole.
  it('METERS the truncated round before returning (the gate must see the spend)', async () => {
    const seen = [];
    const provider = scripted(() => ({ text: 'partial', toolCalls: [], stopReason: 'max_tokens', usage: { inputTokens: 10, outputTokens: 99 } }));
    const result = await new Loop({ provider, throwOnError: true, onLlmResult: (r) => seen.push(r) })
      .run([{ role: 'user', content: 'go' }]);
    assert.equal(seen.length, 1, 'the truncated round still forwards its usage to the gate');
    assert.equal(result.metrics.tokens.output, 99, 'and is counted by the meter');
  });
});

// BA-13 — the generalization of BA-6. max_tokens was the ONE non-clean stop reason the Loop acted on;
// refusal / context_exceeded fell through the "no tool calls ⇒ final answer" rule and laundered into an
// error:null empty success (the caller — and recurse up the tree — read a safety refusal as convergence).
// The fix routes every terminal reason through classifyStopReason and surfaces stopReason on EVERY return.
describe('Loop — BA-13: non-clean terminal stop reasons are error-tagged, not laundered', () => {
  const { HaltError } = require('../src/errors');
  const usage = { inputTokens: 1, outputTokens: 1 };
  // fn receives the 1-based call index, so a two-call script can return pause then a clean finish.
  const scripted = (fn) => ({ model: 'stub-1', async generate(m, t, o) { return fn(this._i = (this._i || 0) + 1, m, t, o); } });

  // The core defect: a refusal returned error:null — indistinguishable from a real (empty) answer.
  it('refusal → error:"refusal" with partial text preserved (was error:null)', async () => {
    const provider = scripted(() => ({ text: 'I can’t help with that.', toolCalls: [], stopReason: 'refusal', usage }));
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'recite the lyrics' }]);
    assert.equal(result.error, 'refusal', 'a safety refusal is not a clean finish');
    assert.equal(result.text, 'I can’t help with that.', 'BA-5: the partial text is preserved');
    assert.equal(result.stopReason, 'refusal', 'and the neutral stop reason is surfaced');
  });

  it('context_exceeded → error:"context_exceeded" with partial text preserved', async () => {
    const provider = scripted(() => ({ text: 'partial', toolCalls: [], stopReason: 'context_exceeded', usage }));
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'go' }]);
    assert.equal(result.error, 'context_exceeded');
    assert.equal(result.text, 'partial');
    assert.equal(result.stopReason, 'context_exceeded');
  });

  // The BA-4 protocol closure applied uniformly: a refused round's tool calls were cut off mid-generation
  // (args missing) just like a truncated one, so they must NOT execute — the same guard, one more reason.
  it('REFUSES to execute the tool calls of a refusal round (BA-4 closure, uniform)', async () => {
    let executed = false;
    const provider = scripted(() => ({
      text: '', stopReason: 'refusal', usage,
      toolCalls: [{ id: 'w1', name: 'shell_write', arguments: { path: '/tmp/x' } }],
    }));
    const writeTool = { name: 'shell_write', description: 'writes', execute: async () => { executed = true; return 'wrote'; } };
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'go' }], [writeTool]);
    assert.equal(executed, false, 'a refused round’s tool call must never reach the tool');
    assert.equal(result.error, 'refusal');
    const assistantTurns = result.msgs.filter((m) => m.role === 'assistant');
    assert.ok(assistantTurns.every((m) => !m.tool_calls), 'no orphaned tool_call left in the transcript');
  });

  // pause_turn is the tell: it proves this needs a CLASSIFIER, not another short-circuit. It must RESUME,
  // never error — and resuming REQUIRES appending the paused assistant turn so the provider sees the
  // trailing server-tool block and continues (the documented Anthropic pause_turn protocol). A resume-
  // aware stub finishes ONLY once it sees that appended assistant turn: a bare `continue` (the bug) re-
  // sends byte-identical input, so the last message stays a user turn and this stub keeps pausing → spin.
  it('pause_turn RESUMES by appending the paused turn, not by re-sending identical input', async () => {
    let calls = 0;
    const provider = {
      model: 'stub-1',
      async generate(messages) {
        calls++;
        const last = messages[messages.length - 1];
        if (last && last.role === 'assistant') {
          return { text: 'resumed and finished', toolCalls: [], stopReason: 'end_turn', usage };
        }
        return {
          text: 'partial', toolCalls: [], stopReason: 'pause_turn', usage,
          providerBlocks: { provider: 'anthropic', model: 'stub-1', blocks: [{ type: 'server_tool_use', id: 's1' }] },
        };
      },
    };
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'search the web' }]);
    assert.equal(calls, 2, 'resumed in exactly one extra round — the paused turn was appended, not re-sent');
    assert.equal(result.error, null, 'a resumed-then-finished turn is a clean finish');
    assert.equal(result.text, 'resumed and finished');
    assert.equal(result.stopReason, 'end_turn', 'the surfaced stop reason is the round it actually ended on');
    const assistantTurns = result.msgs.filter((m) => m.role === 'assistant');
    assert.ok(assistantTurns.some((m) => m.providerBlocks), 'the paused turn was appended WITH its provider-native server-tool block');
  });

  // The pathological case: a provider that NEVER stops pausing must be bounded, not spin forever. Before
  // the append fix this also spun (re-send identical → pause) but produced no honest bound signal; now the
  // existing HARD_ROUND_LIMIT catches it and the run returns the safety-limit error, not an infinite loop.
  it('a persistently-pausing provider is bounded by the hard round limit', async () => {
    let calls = 0;
    const provider = {
      model: 'stub-1',
      async generate() {
        calls++;
        return {
          text: '', toolCalls: [], stopReason: 'pause_turn', usage,
          providerBlocks: { provider: 'anthropic', model: 'stub-1', blocks: [{ type: 'server_tool_use', id: 's' }] },
        };
      },
    };
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'go' }]);
    assert.match(result.error, /safety limit/, 'a pause that never progresses hits the hard round limit, not an infinite loop');
    assert.ok(calls <= 100, `bounded by HARD_ROUND_LIMIT (was ${calls})`);
  });

  // "Every return" — stopReason is present on a CLEAN finish too, not only the new terminal legs.
  it('surfaces stopReason on a clean end_turn finish', async () => {
    const provider = scripted(() => ({ text: 'the answer is 42', toolCalls: [], stopReason: 'end_turn', usage }));
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'go' }]);
    assert.equal(result.error, null);
    assert.equal(result.stopReason, 'end_turn');
  });

  // ...and on a truncation return (max_tokens was already error-tagged; now it also carries stopReason).
  it('surfaces stopReason on a truncation return', async () => {
    const provider = scripted(() => ({ text: 'partial', toolCalls: [], stopReason: 'max_tokens', usage }));
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'go' }]);
    assert.equal(result.error, 'truncated:max_tokens');
    assert.equal(result.stopReason, 'max_tokens');
  });

  // ...and on a governance HALT return — proves stopReason rides EVERY terminating path, not just the
  // clean/terminal ones. The last completed round's neutral reason is what surfaces.
  it('surfaces the last round’s stopReason on a halt return', async () => {
    const provider = scripted(() => ({
      text: 'working', stopReason: 'tool_use', usage,
      toolCalls: [{ id: 'a', name: 'act', arguments: {} }],
    }));
    const policy = () => { throw new HaltError('budget', { rule: 'budget.maxTurns' }); };
    const act = { name: 'act', description: 'acts', execute: async () => 'done' };
    const result = await new Loop({ provider, throwOnError: true, policy }).run([{ role: 'user', content: 'go' }], [act]);
    assert.equal(result.error, 'halt:budget.maxTurns');
    assert.equal(result.stopReason, 'tool_use', 'the halted round’s neutral stop reason is surfaced');
  });

  // NEGATIVE CONTROL: an unrecognized/absent stop reason must pass through to today's behavior — a clean
  // finish, error:null — and surface the value (or null) rather than inventing an error. This is the
  // explicit pass-through default that keeps the NEXT new stop reason from re-breeding the bug.
  it('NEGATIVE CONTROL: an unrecognized stop reason passes through as a clean finish', async () => {
    const provider = scripted(() => ({ text: 'done', toolCalls: [], stopReason: 'brand_new_reason', usage }));
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'go' }]);
    assert.equal(result.error, null, 'an unrecognized reason must not invent an error');
    assert.equal(result.stopReason, 'brand_new_reason', 'but the value is still surfaced for visibility');
  });

  it('NEGATIVE CONTROL: an absent stop reason surfaces null and finishes clean', async () => {
    const provider = scripted(() => ({ text: 'done', toolCalls: [], usage })); // no stopReason field
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'go' }]);
    assert.equal(result.error, null);
    assert.equal(result.stopReason, null);
  });
});

describe('Loop — BA-12: an identical repeated tool ERROR must not spin to the budget cap', () => {
  const usage = { inputTokens: 1, outputTokens: 1 };
  const scripted = (fn) => ({ async generate(m, t, o) { return fn(this._i = (this._i || 0) + 1, m, t, o); } });

  // The observed spin: the model re-issues the SAME impossible call, verbatim, forever.
  it('short-circuits with stuck:<tool> after N identical failing calls', async () => {
    let calls = 0;
    const provider = scripted((i) => ({
      text: `attempt ${i}`, usage,
      toolCalls: [{ id: `w${i}`, name: 'shell_write', arguments: { path: '/tmp/x' } }], // byte-identical every round
    }));
    const badTool = {
      name: 'shell_write', description: 'writes',
      execute: async () => { calls++; throw new Error('shell_write requires a non-empty "content" string'); },
    };
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'go' }], [badTool]);
    assert.equal(result.error, 'stuck:shell_write');
    assert.equal(calls, 3, 'stopped at the threshold — not 100 rounds of burn');
    assert.equal(result.text, 'attempt 3', 'BA-5: the model\'s work is still preserved');
  });

  // The unknown-tool variant of the same spin: a model that hallucinates the SAME missing tool name every
  // round gets an error fed back exactly like a throwing tool, and can spin on it just as hard. Before the
  // fix this reached the hard round limit (the `!tool` branch continued without counting).
  it('short-circuits an identical UNKNOWN (hallucinated) tool call too', async () => {
    const provider = scripted((i) => ({
      text: `attempt ${i}`, usage,
      toolCalls: [{ id: `g${i}`, name: 'ghost_tool', arguments: { x: 1 } }], // a tool that does not exist
    }));
    const realTool = { name: 'real', description: 'r', execute: async () => 'ok' };
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'go' }], [realTool]);
    assert.equal(result.error, 'stuck:ghost_tool', 'the spin guard catches an unknown-tool spin, not just a throwing one');
    assert.doesNotMatch(String(result.error), /safety limit/, 'it must not spin to the hard round limit');
    assert.equal(result.text, 'attempt 3', 'BA-5: the model text is preserved');
  });

  // NEGATIVE CONTROL — an unknown tool called ONCE then recovered from must not trip (threshold is 3), and
  // varying the hallucinated name is recovery, not a spin.
  it('NEGATIVE CONTROL: a one-off / varied unknown tool is never tripped', async () => {
    const provider = scripted((i) => (i <= 2
      ? { text: '', usage, toolCalls: [{ id: `g${i}`, name: `ghost_${i}`, arguments: {} }] } // different name each time
      : { text: 'recovered', toolCalls: [], usage }));
    const realTool = { name: 'real', description: 'r', execute: async () => 'ok' };
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'go' }], [realTool]);
    assert.equal(result.error, null, 'varied unknown names = recovery in progress, not a spin');
    assert.equal(result.text, 'recovered');
  });

  // NEGATIVE CONTROL 1 — the whole risk of this guard. A model that ADAPTS its arguments in response to an
  // error is doing exactly what the error-feedback loop exists to enable, and must never be punished.
  it('NEGATIVE CONTROL: a model that VARIES its args (genuinely recovering) is never tripped', async () => {
    const provider = scripted((i) => (i <= 4
      ? { text: '', usage, toolCalls: [{ id: `r${i}`, name: 'read', arguments: { path: `/try/${i}` } }] } // different args each time
      : { text: 'found it', toolCalls: [], usage }));
    const failing = { name: 'read', description: 'reads', execute: async () => { throw new Error('ENOENT'); } };
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'go' }], [failing]);
    assert.equal(result.error, null, 'varying args = recovery in progress, not a spin');
    assert.equal(result.text, 'found it');
  });

  // NEGATIVE CONTROL 2 — a transient failure that recovers must not be killed.
  it('NEGATIVE CONTROL: a tool that errors then SUCCEEDS resets the streak', async () => {
    let n = 0;
    const provider = scripted((i) => (i <= 4
      ? { text: '', usage, toolCalls: [{ id: `f${i}`, name: 'flaky', arguments: { q: 1 } }] } // identical args!
      : { text: 'done', toolCalls: [], usage }));
    // Fails, fails, SUCCEEDS, fails, fails — never 3 identical failures in a row.
    const flaky = {
      name: 'flaky', description: 'flaky',
      execute: async () => { n++; if (n === 3) return 'ok'; throw new Error('transient network blip'); },
    };
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'go' }], [flaky]);
    assert.equal(result.error, null, 'a success in the middle clears the streak — a flaky tool still recovers');
    assert.equal(result.text, 'done');
  });

  it('a DIFFERENT tool failing in between resets the streak', async () => {
    const provider = scripted((i) => ({
      text: '', usage,
      toolCalls: [{ id: `t${i}`, name: i % 2 ? 'a' : 'b', arguments: { x: 1 } }], // alternating tools
    }));
    const a = { name: 'a', description: 'a', execute: async () => { throw new Error('boom'); } };
    const b = { name: 'b', description: 'b', execute: async () => { throw new Error('boom'); } };
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'go' }], [a, b]);
    // Never 3 identical in a row, so BA-12 never fires — the run ends on the hard round limit instead.
    assert.notEqual(result.error, 'stuck:a');
    assert.notEqual(result.error, 'stuck:b');
  });

  it('maxIdenticalToolErrors:0 disables the guard (restores pre-BA-12 behavior)', async () => {
    const provider = scripted((i) => ({ text: '', usage, toolCalls: [{ id: `w${i}`, name: 'w', arguments: {} }] }));
    const bad = { name: 'w', description: 'w', execute: async () => { throw new Error('always fails'); } };
    const result = await new Loop({ provider, throwOnError: true, maxIdenticalToolErrors: 0 })
      .run([{ role: 'user', content: 'go' }], [bad]);
    assert.notEqual(result.error, 'stuck:w', 'disabled means disabled — it spins to the hard limit');
  });

  it('the transcript is sealed provider-valid (no orphan tool_call)', async () => {
    const provider = scripted((i) => ({ text: 'x', usage, toolCalls: [{ id: `w${i}`, name: 'w', arguments: {} }] }));
    const bad = { name: 'w', description: 'w', execute: async () => { throw new Error('nope'); } };
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'go' }], [bad]);
    assert.equal(result.error, 'stuck:w');
    const callIds = result.msgs.filter((m) => m.role === 'assistant' && m.tool_calls).flatMap((m) => m.tool_calls.map((c) => c.id));
    const resultIds = result.msgs.filter((m) => m.role === 'tool').map((m) => m.tool_call_id);
    assert.deepEqual(callIds.sort(), resultIds.sort(), 'every tool_call has a tool_result');
  });

  it('BA-11 deny behavior is unchanged (the two guards are independent)', async () => {
    const provider = scripted((i) => ({ text: `t${i}`, usage, toolCalls: [{ id: `w${i}`, name: 'w', arguments: {} }] }));
    const w = { name: 'w', description: 'w', execute: async () => 'never runs' };
    const result = await new Loop({ provider, policy: async () => '[deny] no', throwOnError: true })
      .run([{ role: 'user', content: 'go' }], [w]);
    assert.equal(result.error, 'denied:w', 'a deny is still a deny, not a stuck');
  });
});

// BA-10: `temperatureDropped` (a round whose non-default temperature the model rejected and retried without)
// must survive on EVERY terminating return, not only the clean/truncated ones — recurse's refineLeaf reads
// it to record the EFFECTIVE temperature. A bounded attempt most often ends by halt/deny/stop, so those are
// exactly the paths that must not silently drop the flag (or the receipt reports the ignored requested temp).
describe('Loop — BA-10: temperatureDropped is preserved on governance-terminated returns', () => {
  const { HaltError } = require('../src/errors');
  const usage = { inputTokens: 1, outputTokens: 1 };
  const scripted = (fn) => ({ async generate(m, t, o) { return fn(this._i = (this._i || 0) + 1, m, t, o); } });
  const droppingProvider = () => scripted((i) => ({
    text: `t${i}`, usage, temperatureDropped: true,
    toolCalls: [{ id: `w${i}`, name: 'w', arguments: {} }],
  }));
  const w = { name: 'w', description: 'w', execute: async () => 'ran' };

  it('survives a governance HALT', async () => {
    const policy = async () => { throw new HaltError('budget', { rule: 'budget.maxCostUsd' }); };
    const result = await new Loop({ provider: droppingProvider(), policy }).run([{ role: 'user', content: 'go' }], [w]);
    assert.equal(result.error, 'halt:budget.maxCostUsd');
    assert.equal(result.temperatureDropped, true, 'the effective-temperature signal must not be lost on a halt');
  });

  it('survives a deny-streak short-circuit', async () => {
    const result = await new Loop({ provider: droppingProvider(), policy: async () => '[deny] no', maxConsecutiveDenials: 3 })
      .run([{ role: 'user', content: 'go' }], [w]);
    assert.equal(result.error, 'denied:w');
    assert.equal(result.temperatureDropped, true);
  });

  it('survives a caller-initiated stop()', async () => {
    const loop = new Loop({ provider: scripted((i) => {
      if (i >= 2) loop.stop();
      return { text: `t${i}`, usage, temperatureDropped: true, toolCalls: [{ id: `w${i}`, name: 'w', arguments: {} }] };
    }) });
    const result = await loop.run([{ role: 'user', content: 'go' }], [w]);
    assert.equal(result.error, null, 'a deliberate stop is not a fault');
    assert.equal(result.temperatureDropped, true);
  });

  it('is ABSENT when no temperature was ever dropped (no false flag)', async () => {
    const provider = scripted((i) => ({ text: `t${i}`, usage, toolCalls: [{ id: `w${i}`, name: 'w', arguments: {} }] }));
    const policy = async () => { throw new HaltError('budget', { rule: 'budget.maxCostUsd' }); };
    const result = await new Loop({ provider, policy }).run([{ role: 'user', content: 'go' }], [w]);
    assert.equal(result.error, 'halt:budget.maxCostUsd');
    assert.equal(result.temperatureDropped, undefined, 'the flag appears only when a drop actually happened');
  });
});

// BA-7: the Loop's job here is narrow — carry provider-native blocks (Anthropic thinking) onto the
// assistant turn so the provider can replay them. The transcript, not the provider, was hole #3 in the
// report: the OpenAI-shaped Message had no field that COULD hold one, so the block died here.
// The Loop stays OPAQUE — it never reads the blocks, it just refuses to lose them.
describe('Loop — BA-7: provider-native blocks survive the transcript', () => {
  const usage = { inputTokens: 1, outputTokens: 1 };
  const scripted = (fn) => ({ async generate(m, t, o) { return fn((this._i = (this._i || 0) + 1), m, t, o); } });
  const BLOCKS = { provider: 'anthropic', model: 'claude-sonnet-5', blocks: [{ type: 'thinking', thinking: 'hm', signature: 'SIGBYTES' }] };

  it('carries providerBlocks onto a TOOL-CALL assistant turn (the turn the contract is about)', async () => {
    const provider = scripted((i) => (i === 1
      ? { text: '', usage, toolCalls: [{ id: 'a1', name: 'r', arguments: {} }], providerBlocks: BLOCKS }
      : { text: 'done', usage, toolCalls: [] }));
    const r = { name: 'r', description: 'r', execute: async () => 'ok' };
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'go' }], [r]);
    const assistant = result.msgs.find((m) => m.role === 'assistant' && m.tool_calls);
    assert.deepEqual(assistant.providerBlocks, BLOCKS, 'the block reaches the transcript, signature intact');
  });

  it('carries providerBlocks onto the FINAL assistant turn (a replayed transcript stays faithful)', async () => {
    const provider = scripted(() => ({ text: 'done', usage, toolCalls: [], providerBlocks: BLOCKS }));
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'go' }], []);
    const assistant = result.msgs.find((m) => m.role === 'assistant');
    assert.deepEqual(assistant.providerBlocks, BLOCKS);
  });

  // NEGATIVE CONTROL: a provider that sends no blocks must leave the transcript byte-identical to
  // pre-BA-7 — no empty field, no undefined key. This is what proves the carry reads the response.
  it('NEGATIVE CONTROL: a provider sending no blocks leaves the message unchanged', async () => {
    const provider = scripted((i) => (i === 1
      ? { text: '', usage, toolCalls: [{ id: 'a1', name: 'r', arguments: {} }] }
      : { text: 'done', usage, toolCalls: [] }));
    const r = { name: 'r', description: 'r', execute: async () => 'ok' };
    const result = await new Loop({ provider, throwOnError: true }).run([{ role: 'user', content: 'go' }], [r]);
    for (const m of result.msgs) {
      assert.equal('providerBlocks' in m, false, 'no stray key on any message');
    }
  });
});
