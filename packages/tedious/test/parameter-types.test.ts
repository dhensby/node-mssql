import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { TYPES } from 'tedious';
import { inferParameterType } from '../src/parameter-types.js';

describe('inferParameterType — primitives', () => {
	test('null → NVarChar(null)', () => {
		const r = inferParameterType(null, 'p0');
		assert.equal(r.type, TYPES.NVarChar);
		assert.equal(r.value, null);
	});

	test('undefined → NVarChar(null) — typed-NULL on the wire', () => {
		const r = inferParameterType(undefined, 'p0');
		assert.equal(r.type, TYPES.NVarChar);
		assert.equal(r.value, null);
	});

	test('string → NVarChar', () => {
		const r = inferParameterType('hello', 'p0');
		assert.equal(r.type, TYPES.NVarChar);
		assert.equal(r.value, 'hello');
	});

	test('boolean true → Bit', () => {
		const r = inferParameterType(true, 'p0');
		assert.equal(r.type, TYPES.Bit);
		assert.equal(r.value, true);
	});

	test('boolean false → Bit', () => {
		const r = inferParameterType(false, 'p0');
		assert.equal(r.type, TYPES.Bit);
		assert.equal(r.value, false);
	});

	test('bigint → BigInt', () => {
		const r = inferParameterType(123456789012345678901234567890n, 'p0');
		assert.equal(r.type, TYPES.BigInt);
		assert.equal(r.value, 123456789012345678901234567890n);
	});
});

describe('inferParameterType — numbers', () => {
	test('safe positive integer → Int', () => {
		const r = inferParameterType(42, 'p0');
		assert.equal(r.type, TYPES.Int);
		assert.equal(r.value, 42);
	});

	test('safe negative integer → Int', () => {
		const r = inferParameterType(-100, 'p0');
		assert.equal(r.type, TYPES.Int);
		assert.equal(r.value, -100);
	});

	test('zero → Int', () => {
		const r = inferParameterType(0, 'p0');
		assert.equal(r.type, TYPES.Int);
		assert.equal(r.value, 0);
	});

	test('Int32 max → Int', () => {
		const r = inferParameterType(2_147_483_647, 'p0');
		assert.equal(r.type, TYPES.Int);
	});

	test('above Int32 max → Float (wider range)', () => {
		const r = inferParameterType(2_147_483_648, 'p0');
		assert.equal(r.type, TYPES.Float);
		assert.equal(r.value, 2_147_483_648);
	});

	test('below Int32 min → Float', () => {
		const r = inferParameterType(-2_147_483_649, 'p0');
		assert.equal(r.type, TYPES.Float);
	});

	test('non-integer → Float', () => {
		const r = inferParameterType(3.14, 'p0');
		assert.equal(r.type, TYPES.Float);
		assert.equal(r.value, 3.14);
	});
});

describe('inferParameterType — date and binary', () => {
	test('Date → DateTime2', () => {
		const date = new Date('2026-05-06T00:00:00Z');
		const r = inferParameterType(date, 'p0');
		assert.equal(r.type, TYPES.DateTime2);
		assert.equal(r.value, date);
	});

	test('Uint8Array → VarBinary', () => {
		const buf = new Uint8Array([1, 2, 3]);
		const r = inferParameterType(buf, 'p0');
		assert.equal(r.type, TYPES.VarBinary);
		assert.deepEqual(r.value, Buffer.from([1, 2, 3]), 'tedious accepts only a Buffer');
	});

	test('a view of part of a buffer sends only that part', () => {
		const r = inferParameterType(new Uint8Array([1, 2, 3, 4]).subarray(1, 3), 'p0');
		assert.deepEqual(r.value, Buffer.from([2, 3]));
	});

	test('an empty Uint8Array is declared with a length that the server accepts', () => {
		assert.deepEqual(inferParameterType(new Uint8Array(0), 'p0').options, { length: 1 });
	});

	test('Buffer (which extends Uint8Array) → VarBinary', () => {
		const buf = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
		const r = inferParameterType(buf, 'p0');
		assert.equal(r.type, TYPES.VarBinary);
		assert.deepEqual(r.value, buf);
	});
});

describe('inferParameterType — unsupported types', () => {
	test('NaN and the infinities throw a TypeError that names the parameter', () => {
		for (const value of [NaN, Infinity, -Infinity]) {
			assert.throws(() => inferParameterType(value, 'p0'), { name: 'TypeError', message: /Parameter "p0"/ });
		}
	});

	test('plain object throws a TypeError for an unsupported type', () => {
		assert.throws(
			() => inferParameterType({ x: 1 }, 'p0'),
			(err: unknown) => {
				assert.ok(err instanceof TypeError);
				assert.match(err.message, /Cannot infer a SQL type for parameter "p0"/);
				return true;
			},
		);
	});

	test('array throws TypeError', () => {
		assert.throws(() => inferParameterType([1, 2, 3], 'p0'), TypeError);
	});

	test('Symbol throws TypeError', () => {
		assert.throws(() => inferParameterType(Symbol('x'), 'p0'), TypeError);
	});

	test('function throws TypeError', () => {
		assert.throws(() => inferParameterType(() => 0, 'p0'), TypeError);
	});
});
