'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { FallbackProvider } = require('../src/provider-fallback');
const { Loop } = require('../src/loop');

const ok = (text = 'ok') => ({ generate: async () => ({ text, toolCalls: [], usage: {} }) });
const fail = (msg = 'down') => ({ generate: async () => { throw new Error(msg); } });

describe('FallbackProvider', () => {
  it('returns result from first provider on success', async () => {
    const fb = new FallbackProvider([ok('first'), ok('second')]);
    const result = await fb.generate([]);
    assert.equal(result.text, 'first');
  });

  it('falls back when first fails', async () => {
    const fb = new FallbackProvider([fail('p1 down'), ok('p2')]);
    const result = await fb.generate([]);
    assert.equal(result.text, 'p2');
  });

  it('throws AggregateError when all fail', async () => {
    const fb = new FallbackProvider([fail('a'), fail('b')]);
    await assert.rejects(
      () => fb.generate([]),
      (err) => {
        assert.ok(err instanceof AggregateError);
        assert.equal(err.errors.length, 2);
        assert.equal(err.errors[0].message, 'a');
        assert.equal(err.errors[1].message, 'b');
        return true;
      }
    );
  });

  it('shouldFallback=false stops fallback', async () => {
    const fb = new FallbackProvider([fail('auth'), ok('p2')], {
      shouldFallback: () => false,
    });
    await assert.rejects(
      () => fb.generate([]),
      { message: 'auth' }
    );
  });

  it('onFallback fires with indices', async () => {
    const calls = [];
    const fb = new FallbackProvider([fail('err'), ok('ok')], {
      onFallback: (err, from, to) => calls.push({ msg: err.message, from, to }),
    });
    await fb.generate([]);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { msg: 'err', from: 0, to: 1 });
  });

  it('rejects empty providers array', () => {
    assert.throws(() => new FallbackProvider([]), /requires at least one provider/);
  });

  it('per-call options (incl. thinking) are forwarded UNCHANGED to every provider in the chain, incl. the fallback', async () => {
    const seen = [];
    const capture = (fails) => ({ generate: async (m, t, o) => { seen.push(o); if (fails) throw new Error('down'); return { text: 'ok', toolCalls: [], usage: {} }; } });
    const opts = { thinking: { type: 'disabled' }, toolChoice: { name: 'x' } };
    await new FallbackProvider([capture(true), capture(false)]).generate([], [], opts);
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[0], opts);
    assert.deepEqual(seen[1], opts, 'the 2nd (mixed-vendor) provider receives the first provider\'s per-call thinking');
  });
  describe('ownsCycle passes through from any member', () => {
    const own = { ...ok(), ownsCycle: true };
    it('is true when any member owns its cycle, falsy otherwise', () => {
      assert.equal(new FallbackProvider([ok(), own]).ownsCycle, true);
      assert.ok(!new FallbackProvider([ok(), ok()]).ownsCycle);
    });
    it('a plain-object provider without a name still reads provider \'unknown\' in the error', () => {
      assert.throws(() => new Loop({ provider: { ...own }, trim: () => {} }), /provider 'unknown'/);
    });
    it('error text names the class (never provider unknown), while the metering `provider` stays null', async () => {
      assert.throws(() => new Loop({ provider: new FallbackProvider([own]), trim: () => {} }), /provider 'FallbackProvider'/);
      const payloads = [];
      const loop = new Loop({ provider: new FallbackProvider([ok()]), onLlmResult: (p) => payloads.push(p) });
      await loop.run([{ role: 'user', content: 'hi' }]);
      assert.ok(payloads.length > 0);
      assert.equal(payloads[0].provider, null);
    });
  });

  // Rule: the Loop refuses an option only when it could be SILENTLY DEAD for a member that may serve the call.
  // assemble/trim/checkArgs: any cycle-owning member kills them. Loop policy: only a cycle-owning member
  // WITHOUT its own policy (an http member is gated by the Loop policy, a native one by its own).
  describe('Loop guards x provider shape (table)', () => {
    const native = () => ({ ...ok(), ownsCycle: true });
    const gatedNative = () => ({ ...ok(), ownsCycle: true, policy: () => ({ allow: true }) });
    const opts = {
      policy: () => ({ allow: true }),
      trim: () => {},
      assemble: () => {},
      checkArgs: true,
    };
    // [label, provider factory, expected throw per option]
    const rows = [
      ['direct native, no own policy', () => native(), { policy: true, trim: true, assemble: true, checkArgs: true }],
      ['direct native, own policy', () => gatedNative(), { policy: false, trim: true, assemble: true, checkArgs: true }],
      ['Fallback([http, native no policy])', () => new FallbackProvider([ok(), native()]), { policy: true, trim: true, assemble: true, checkArgs: true }],
      ['Fallback([http, native own policy])', () => new FallbackProvider([ok(), gatedNative()]), { policy: false, trim: true, assemble: true, checkArgs: true }],
      ['Fallback([native own policy, native no policy])', () => new FallbackProvider([gatedNative(), native()]), { policy: true, trim: true, assemble: true, checkArgs: true }],
      ['Fallback([http, http])', () => new FallbackProvider([ok(), ok()]), { policy: false, trim: false, assemble: false, checkArgs: false }],
      // nested chains: the inner chain's own getters must be consulted, not just its `ownsCycle`/`policy` fields
      ['flat Fallback([http, native own policy]) (probe case)', () => new FallbackProvider([ok(), gatedNative()]), { policy: false, trim: true, assemble: true, checkArgs: true }],
      ['nested Fallback([Fallback([native own policy])])', () => new FallbackProvider([new FallbackProvider([gatedNative()])]), { policy: false, trim: true, assemble: true, checkArgs: true }],
      ['nested Fallback([http, Fallback([native own policy])])', () => new FallbackProvider([ok(), new FallbackProvider([gatedNative()])]), { policy: false, trim: true, assemble: true, checkArgs: true }],
      ['flat Fallback([http, native no policy]) (probe case)', () => new FallbackProvider([ok(), native()]), { policy: true, trim: true, assemble: true, checkArgs: true }],
      ['nested Fallback([Fallback([native no policy])])', () => new FallbackProvider([new FallbackProvider([native()])]), { policy: true, trim: true, assemble: true, checkArgs: true }],
      ['nested Fallback([http, Fallback([native own policy, native no policy])])', () => new FallbackProvider([ok(), new FallbackProvider([gatedNative(), native()])]), { policy: true, trim: true, assemble: true, checkArgs: true }],
      ['deep Fallback([Fallback([Fallback([native own policy])])])', () => new FallbackProvider([new FallbackProvider([new FallbackProvider([gatedNative()])])]), { policy: false, trim: true, assemble: true, checkArgs: true }],
    ];
    for (const [label, make, expected] of rows) {
      for (const opt of Object.keys(opts)) {
        it(`${label} + ${opt} ${expected[opt] ? 'THROWS' : 'constructs'}`, () => {
          const build = () => new Loop({ provider: make(), [opt]: opts[opt] });
          if (expected[opt]) assert.throws(build, /owns its own turn cycle/);
          else assert.doesNotThrow(build);
        });
      }
    }
  });
});
