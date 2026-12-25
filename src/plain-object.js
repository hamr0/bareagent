'use strict';

/**
 * True for an object literal or `Object.create(null)`; false for arrays, class instances, etc. Internal.
 * @param {any} v
 * @returns {boolean}
 */
const isPlainObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

module.exports = { isPlainObject };
