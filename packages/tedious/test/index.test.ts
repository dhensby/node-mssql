import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { tediousDriver } from '../src/index.js';

describe('@tediousjs/mssql-tedious', () => {
	test('exports a `tediousDriver` factory', () => {
		assert.equal(typeof tediousDriver, 'function');
	});

	test('factory builds a Driver with the expected shape', () => {
		const driver = tediousDriver();
		assert.equal(driver.name, 'tedious');
		assert.equal(typeof driver.open, 'function');
		assert.equal(typeof driver.types, 'object');
	});

	test('CommonJS code can require() the core package', () => {
		const require = createRequire(import.meta.url);
		const core = require('@tediousjs/mssql-core') as Record<string, unknown>;
		const errors = require('@tediousjs/mssql-core/errors') as Record<string, unknown>;
		assert.equal(typeof core['createClient'], 'function', 'require() should expose the named exports');
		assert.equal(errors['QueryError'], core['QueryError'], 'both entry points should share one class identity');
	});
});
