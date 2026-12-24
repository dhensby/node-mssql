import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { assertIsolationLevel, assertParameterName } from '../../src/index.js';

describe('assertParameterName()', () => {
	const valid = ['id', 'p0', '0', '_a', 'a$b', 'a#b', 'constructor', 'naïve', '名前', 'a'.repeat(127)];
	for (const name of valid) {
		test(`accepts ${JSON.stringify(name.slice(0, 20))} (length ${name.length})`, () => {
			assert.doesNotThrow(() => { assertParameterName(name); });
		});
	}

	const invalid: [string, unknown][] = [
		['an empty string', ''],
		['a space', 'a b'],
		['a quote', "a'b"],
		['a comma', 'a,b'],
		['a line break', 'a\nb'],
		['a trailing line break', 'a\n'],
		['a comment marker', 'a--'],
		['a parenthesis', 'a('],
		['a zero-width space', 'a\u200bb'],
		['a name over 127 characters', 'a'.repeat(128)],
		['__proto__', '__proto__'],
		['a number', 1],
		['undefined', undefined],
		['null', null],
		['a symbol', Symbol('a')],
		['an object with toString()', { toString: () => 'id' }],
	];
	for (const [why, name] of invalid) {
		test(`rejects ${why}`, () => {
			assert.throws(() => { assertParameterName(name); }, TypeError);
		});
	}
});

describe('assertIsolationLevel()', () => {
	test('accepts every supported level', () => {
		for (const level of ['read uncommitted', 'read committed', 'repeatable read', 'snapshot', 'serializable']) {
			assert.doesNotThrow(() => { assertIsolationLevel(level); });
		}
	});

	for (const level of ['Serializable', 'READ COMMITTED', 'ReadCommitted', '', 'constructor', undefined, null, 4]) {
		test(`rejects ${JSON.stringify(level) ?? 'undefined'}`, () => {
			assert.throws(() => { assertIsolationLevel(level); }, TypeError);
		});
	}
});
