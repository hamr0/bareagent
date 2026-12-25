'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isPlainObject } = require('../src/plain-object');

test('isPlainObject: only object literals and null-prototype objects', () => {
  class C {}
  const cases = [
    ['null', null, false], ['undefined', undefined, false], ['{}', {}, true],
    ['Object.create(null)', Object.create(null), true], ['[]', [], false], ['Map', new Map(), false],
    ['Date', new Date(), false], ['class instance', new C(), false], ['boxed String', new String('a'), false],
    ['regexp', /x/, false], ['function', () => 1, false], ['string', 's', false], ['number', 1, false],
    ['array with a null prototype', Object.setPrototypeOf([], null), false],
  ];
  for (const [label, value, expected] of cases) assert.equal(isPlainObject(value), expected, label);
});
