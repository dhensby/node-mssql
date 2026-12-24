// Unit tests for `TediousConnectionWrapper` that need a precise order of
// tedious events, which a live server cannot be made to give. The normal
// paths are covered against a real server by `driver.int.ts`.

import { describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { RequestError, type Connection as TediousConnection, type Request } from 'tedious';
import { ConnectionError, type ConnectionClosePayload, QueryError, type ResultEvent } from '@tediousjs/mssql-core';
import { TediousConnectionWrapper } from '../src/connection.js';

class FakeTedious extends EventEmitter {
	closed = false;
	inTransaction = false;

	// tedious runs a request's callback and then emits `requestCompleted`.
	complete(request: Request, err?: Error): void {
		(request as unknown as { callback(err?: Error): void }).callback(err);
	}

	execSqlBatch = mock.fn((request: Request): void => { this.complete(request); });
	execSql = mock.fn((request: Request): void => { this.complete(request); });
	beginTransaction = mock.fn((callback: (err?: Error) => void): void => { callback(); });

	close = mock.fn((): void => {
		if (this.closed) return;
		this.closed = true;
		process.nextTick(() => { this.emit('end'); });
	});
}

const wrap = (): { tedious: FakeTedious; conn: TediousConnectionWrapper } => {
	const tedious = new FakeTedious();
	return { tedious, conn: new TediousConnectionWrapper(tedious as unknown as TediousConnection, 'conn_1') };
};

const collect = async (events: AsyncIterable<ResultEvent>): Promise<ResultEvent[]> => {
	const out: ResultEvent[] = [];
	for await (const event of events) out.push(event);
	return out;
};

const serverError = (message: string, number: number): RequestError =>
	Object.assign(new RequestError(message, 'EREQUEST'), { number, state: 1, class: 16 });

describe('TediousConnectionWrapper.execute()', { timeout: 5_000 }, () => {
	test('a request that tedious fails synchronously rejects', async () => {
		const { tedious, conn } = wrap();
		tedious.execSqlBatch.mock.mockImplementation((request: Request) => {
			tedious.complete(request, serverError('boom', 50000));
		});
		await assert.rejects(collect(conn.execute({ sql: 'x' })), QueryError);
	});

	test('a closed connection rejects with ConnectionError and sends nothing', async () => {
		const { tedious, conn } = wrap();
		tedious.close();
		await assert.rejects(collect(conn.execute({ sql: 'x' })), ConnectionError);
		await assert.rejects(conn.ping(), ConnectionError);
		await assert.rejects(conn.beginTransaction(), ConnectionError);
		assert.equal(tedious.execSqlBatch.mock.callCount(), 0, 'nothing should be sent');
	});

	test('a signal that has already aborted sends nothing', async () => {
		const { tedious, conn } = wrap();
		await assert.rejects(collect(conn.execute({ sql: 'x' }, AbortSignal.abort())), { name: 'AbortError' });
		assert.equal(tedious.execSqlBatch.mock.callCount(), 0, 'nothing should be sent');
	});

	test('an invalid parameter name rejects with TypeError and sends nothing', async () => {
		const { tedious, conn } = wrap();
		await assert.rejects(collect(conn.execute({ sql: 'x', params: [{ name: 'a b', value: 1 }] })), TypeError);
		assert.equal(tedious.execSql.mock.callCount(), 0, 'nothing should be sent');
	});

	test('messages are reported in order, and the listeners are removed afterwards', async () => {
		const { tedious, conn } = wrap();
		const token = { state: 1, class: 0, serverName: 's', procName: '', lineNumber: 1 };
		tedious.execSqlBatch.mock.mockImplementation((request: Request) => {
			tedious.emit('infoMessage', { ...token, number: 0, message: 'printed' });
			tedious.emit('infoMessage', { ...token, number: 5701, message: 'Changed database context' });
			tedious.emit('databaseChange', 'other');
			tedious.emit('rollbackTransaction');
			tedious.complete(request);
		});
		assert.deepEqual(await collect(conn.execute({ sql: 'x' })), [
			{ kind: 'print', message: 'printed' },
			{
				kind: 'info', number: 5701, state: 1, class: 0,
				message: 'Changed database context', serverName: 's', lineNumber: 1,
			},
			{ kind: 'envChange', type: 'database', newValue: 'other' },
			{ kind: 'envChange', type: 'rollbackTransaction', newValue: '' },
		]);
		for (const name of ['infoMessage', 'databaseChange', 'languageChange', 'charsetChange', 'rollbackTransaction']) {
			assert.equal(tedious.listenerCount(name), 0, `the ${name} listener should be removed`);
		}
	});
});

describe('TediousConnectionWrapper — argument checks', () => {
	test('an unknown isolation level rejects and sends nothing', async () => {
		const { tedious, conn } = wrap();
		for (const isolationLevel of ['Serializable', 'constructor']) {
			await assert.rejects(conn.beginTransaction({ isolationLevel: isolationLevel as 'serializable' }), TypeError);
		}
		await assert.rejects(conn.beginTransaction({ name: 'a'.repeat(33) }), TypeError);
		assert.equal(tedious.beginTransaction.mock.callCount(), 0, 'nothing should be sent');
	});
});

describe('TediousConnectionWrapper — closing', { timeout: 5_000 }, () => {
	const watch = (conn: TediousConnectionWrapper): ConnectionClosePayload[] => {
		const seen: ConnectionClosePayload[] = [];
		conn.on('close', (payload) => { seen.push(payload); });
		return seen;
	};

	test('close() emits `close` with reason "user"; repeat calls share the outcome', async () => {
		const { tedious, conn } = wrap();
		const seen = watch(conn);
		await Promise.all([conn.close(), conn.close()]);
		await conn.close();
		assert.equal(tedious.close.mock.callCount(), 1);
		assert.deepEqual(seen, [{ reason: 'user' }]);
	});

	test('close() resolves when the connection has already ended', async () => {
		const { tedious, conn } = wrap();
		const seen = watch(conn);
		tedious.closed = true;
		tedious.emit('end');
		await conn.close();
		assert.deepEqual(seen, [{ reason: 'remote' }]);
	});

	test('a socket error is reported on `close`, and is the cause of later failures', async () => {
		const { tedious, conn } = wrap();
		const seen = watch(conn);
		tedious.closed = true;
		tedious.emit('error', new Error('socket hang up'));
		tedious.emit('end');
		assert.equal(seen.length, 1);
		assert.equal(seen[0]?.reason, 'error');
		await assert.rejects(conn.ping(), (err) => err instanceof ConnectionError && err.cause === seen[0]?.error);
	});
});
