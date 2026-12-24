// In a file of its own so that the 16-second wait runs in parallel with the
// other integration tests.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@tediousjs/mssql-core';
import { tediousDriver } from '../src/index.js';
import { requireIntegrationConfig } from './integration.js';

test('a query is not stopped by the 15-second default of tedious', { timeout: 60_000 }, async () => {
	const { host, port, database, user, password } = requireIntegrationConfig();
	await using client = await createClient({
		driver: tediousDriver(),
		credential: { kind: 'password', userName: user, password },
		transport: { host, port, database, trustServerCertificate: true },
	}).connect();
	assert.deepEqual(await client.sql`WAITFOR DELAY '00:00:16'; SELECT 1 AS n`, [{ n: 1 }]);
});
