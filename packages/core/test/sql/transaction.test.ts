// Tests for `sql.transaction()` + `Transaction` (ADR-0006).
//
// `sql.transaction()` reserves a connection, issues BEGIN TRANSACTION
// with the resolved isolation level, and returns a `Transaction` —
// callable + `.unsafe` + `.commit` / `.rollback` / `.savepoint` +
// `Symbol.asyncDispose`. Disposal default is rollback if neither
// commit nor rollback was called.
//
// Isolation level resolution: per-call override > client-level
// default > library default ('read committed').

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import {
	type IsolationLevel,
	QueryError,
	type Savepoint,
	makePoolBoundSqlTag,
	StateError,
	TransactionError,
} from '../../src/index.js';
import { fakeConnection, fakePool } from '../support/fakes.js';

// ─── Test fixtures ──────────────────────────────────────────────────────────

const makePool = (defaultLevel?: IsolationLevel) => {
	// `detectOverlap` models TDS's one-request-per-connection rule: any wire op
	// that starts while another is in flight is a serialisation bug and throws
	// rather than being silently masked. Each op holds the connection across
	// one microtask — long enough for a racing caller to be caught.
	const conn = fakeConnection({ detectOverlap: true });
	const { pool, release, destroyConnection } = fakePool(conn);
	const sql = makePoolBoundSqlTag(
		{
			run(req, signal) {
				return (async function* () {
					await using pooled = await pool.acquire(signal);
					for await (const ev of pooled.connection.execute(req, signal)) {
						yield ev;
					}
				})();
			},
		},
		(signal) => pool.acquire(signal),
		defaultLevel,
	);
	return { sql, conn, pool, release, destroyConnection };
};

// ─── sql.transaction() — builder + Transaction shape ───────────────────────

describe('sql.transaction() — builder shape', () => {
	test('await sql.transaction() returns a Transaction (callable + lifecycle)', async () => {
		const { sql, conn, pool } = makePool();
		const tx = await sql.transaction();
		try {
			assert.equal(typeof tx, 'function');
			assert.equal(typeof tx.unsafe, 'function');
			assert.equal(typeof tx.commit, 'function');
			assert.equal(typeof tx.rollback, 'function');
			assert.equal(typeof tx.savepoint, 'function');
			assert.equal(typeof tx.rollbackSavepoint, 'function');
			assert.equal(typeof tx.releaseSavepoint, 'function');
			assert.equal(typeof tx[Symbol.asyncDispose], 'function');
			assert.equal(tx.state, 'open');
			assert.equal(pool.acquire.mock.callCount(), 1, 'acquire should fire during BEGIN');
			assert.equal(conn.beginTransaction.mock.callCount(), 1);
		} finally {
			await tx.rollback();
		}
	});

	test('builder is lazy — no acquire / no BEGIN until awaited', () => {
		const { sql, conn, pool } = makePool();
		sql.transaction();  // build only
		assert.equal(pool.acquire.mock.callCount(), 0);
		assert.equal(conn.beginTransaction.mock.callCount(), 0);
	});

	test('default isolation level is `read committed` when neither client nor per-call override applies', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		try {
			assert.equal(conn.beginTransaction.mock.calls[0]!.arguments[0]!.isolationLevel, 'read committed');
		} finally {
			await tx.rollback();
		}
	});

	test('client-level default is honoured when no per-call override', async () => {
		const { sql, conn } = makePool('serializable');
		const tx = await sql.transaction();
		try {
			assert.equal(conn.beginTransaction.mock.calls[0]!.arguments[0]!.isolationLevel, 'serializable');
		} finally {
			await tx.rollback();
		}
	});

	test('per-call .isolationLevel() overrides the client default', async () => {
		const { sql, conn } = makePool('serializable');
		const tx = await sql.transaction().isolationLevel('snapshot');
		try {
			assert.equal(conn.beginTransaction.mock.calls[0]!.arguments[0]!.isolationLevel, 'snapshot');
		} finally {
			await tx.rollback();
		}
	});

	test('.isolationLevel() rejects an unknown level before any acquire', () => {
		const { sql, pool } = makePool();
		for (const level of ['Serializable', 'constructor', undefined]) {
			assert.throws(() => sql.transaction().isolationLevel(level as IsolationLevel), TypeError);
		}
		assert.equal(pool.acquire.mock.callCount(), 0, 'no connection should be acquired');
	});

	test('.signal(s) and .isolationLevel(l) chain (return the same builder)', () => {
		const { sql } = makePool();
		const builder = sql.transaction();
		const ac = new AbortController();
		assert.equal(builder.signal(ac.signal), builder);
		assert.equal(builder.isolationLevel('serializable'), builder);
	});

	test('aborted signal propagates to acquire — builder rejects', async () => {
		const { sql } = makePool();
		const ac = new AbortController();
		ac.abort(new Error('caller cancelled'));
		await assert.rejects(
			async () => { await sql.transaction().signal(ac.signal); },
			/caller cancelled/,
		);
	});

	test('BEGIN failure releases the acquired connection', async () => {
		const { sql, conn, pool, release } = makePool();
		conn.failBegin = new Error('begin denied');
		await assert.rejects(
			async () => { await sql.transaction(); },
			/begin denied/,
		);
		// Acquired but BEGIN errored — release must have fired.
		assert.equal(pool.acquire.mock.callCount(), 1);
		assert.equal(release.mock.callCount(), 1, 'the connection should be released after a BEGIN failure');
	});

	test('.signal() / .isolationLevel() after the builder has been awaited throw', async () => {
		const { sql } = makePool();
		const builder = sql.transaction();
		const tx = await builder;
		try {
			assert.throws(() => builder.signal(new AbortController().signal), StateError);
			assert.throws(() => builder.isolationLevel('snapshot'), StateError);
		} finally {
			await tx.rollback();
		}
	});
});

// ─── Transaction — query execution + commit / rollback ─────────────────────

describe('Transaction — query execution', () => {
	test('queries run on the pinned connection (no extra pool acquires)', async () => {
		const { sql, conn, pool } = makePool();
		const tx = await sql.transaction();
		try {
			await tx`SELECT 1`;
			await tx`SELECT 2`;
			await tx`SELECT 3`;
			assert.equal(conn.execute.mock.callCount(), 3);
			assert.equal(pool.acquire.mock.callCount(), 1, 'there should be one acquire across BEGIN + 3 queries');
		} finally {
			await tx.rollback();
		}
	});

	test('.unsafe() works on a transaction', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		try {
			await tx.unsafe('SELECT * FROM t WHERE id = @id', { id: 7 });
			assert.equal(conn.execute.mock.calls[0]!.arguments[0].sql, 'SELECT * FROM t WHERE id = @id');
			assert.deepEqual(conn.execute.mock.calls[0]!.arguments[0].params, [{ name: 'id', value: 7 }]);
		} finally {
			await tx.rollback();
		}
	});

	test('Promise.all serialises FIFO on the pinned connection', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		try {
			await Promise.all([
				tx`SELECT 1`,
				tx`SELECT 2`,
				tx`SELECT 3`,
			]);
			assert.deepEqual(
				conn.execute.mock.calls.map((call) => call.arguments[0].sql),
				['SELECT 1', 'SELECT 2', 'SELECT 3'],
			);
		} finally {
			await tx.rollback();
		}
	});
});

// ─── Transaction — lifecycle (commit / rollback / dispose) ─────────────────

describe('Transaction — lifecycle', () => {
	test('commit() sends COMMIT and releases the connection', async () => {
		const { sql, conn, release } = makePool();
		const tx = await sql.transaction();
		await tx.commit();
		assert.equal(conn.commit.mock.callCount(), 1);
		assert.equal(release.mock.callCount(), 1);
		assert.equal(tx.state, 'committed');
	});

	test('rollback() sends ROLLBACK and releases the connection', async () => {
		const { sql, conn, release } = makePool();
		const tx = await sql.transaction();
		await tx.rollback();
		assert.equal(conn.rollback.mock.callCount(), 1);
		assert.equal(release.mock.callCount(), 1);
		assert.equal(tx.state, 'rolled-back');
	});

	test('commit() is idempotent — second call no-ops', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		await tx.commit();
		await tx.commit();  // no-op
		assert.equal(conn.commit.mock.callCount(), 1);
	});

	test('queries after commit() throw StateError', async () => {
		const { sql } = makePool();
		const tx = await sql.transaction();
		await tx.commit();
		assert.throws(() => tx`SELECT 1`, StateError);
		assert.throws(() => tx.unsafe('SELECT 1'), StateError);
	});

	test('await using disposes (rollback default) on scope exit', async () => {
		const { sql, conn, release } = makePool();
		{
			await using _tx = await sql.transaction();
			// fall off the scope without commit
		}
		assert.equal(conn.rollback.mock.callCount(), 1, 'dispose-without-commit should run rollback');
		assert.equal(release.mock.callCount(), 1);
	});

	test('await using does NOT roll back if commit() ran inside the scope', async () => {
		const { sql, conn } = makePool();
		{
			await using tx = await sql.transaction();
			await tx.commit();
		}
		assert.equal(conn.commit.mock.callCount(), 1);
		assert.equal(conn.rollback.mock.callCount(), 0, 'there should be no rollback after an explicit commit');
	});
});

// ─── Savepoints — transaction-managed bookmarks ────────────────────────────
//
// `tx.savepoint()` → SAVE TRANSACTION + a thin handle. `sp.rollback()` →
// ROLLBACK TRANSACTION <name> (discard work since the mark). `sp.release()`
// → drop the mark keeping its work (application-layer, no wire op).
// Kept-by-default; `await using sp` disposal releases. Queries run on tx.

describe('Transaction — savepoints', () => {
	test('tx.savepoint() issues SAVE TRANSACTION and returns a handle', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		try {
			const sp = await tx.savepoint();
			assert.equal(conn.savepoint.mock.callCount(), 1);
			assert.match(conn.savepoint.mock.calls[0]!.arguments[0], /^sp_[0-9a-f]{10}_\d+$/);
			assert.equal(sp.name, conn.savepoint.mock.calls[0]!.arguments[0]);
			assert.equal(sp.state, 'active');
			assert.equal(typeof sp.rollback, 'function');
			assert.equal(typeof sp.release, 'function');
			assert.equal(typeof sp[Symbol.asyncDispose], 'function');
		} finally {
			await tx.rollback();
		}
	});

	test('queries run on the transaction (savepoints are markers, not scopes)', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		try {
			await tx.savepoint();
			await tx`SELECT 1`;
			await tx`SELECT 2`;
			assert.equal(conn.execute.mock.callCount(), 2);
		} finally {
			await tx.rollback();
		}
	});

	test('sp.rollback() issues ROLLBACK TRANSACTION <name> and discards work', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		try {
			const sp = await tx.savepoint();
			await sp.rollback();
			assert.deepEqual(conn.rollbackToSavepoint.mock.calls.map((call) => call.arguments[0]), [sp.name]);
			assert.equal(sp.state, 'rolled-back');
		} finally {
			await tx.rollback();
		}
	});

	test('sp.release() drops the mark with NO wire op, keeping work', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		try {
			const sp = await tx.savepoint();
			await sp.release();
			assert.equal(conn.rollbackToSavepoint.mock.callCount(), 0, 'there should be no ROLLBACK TO (release is app-layer)');
			assert.equal(sp.state, 'released');
		} finally {
			await tx.rollback();
		}
	});

	test('await using sp disposal RELEASES (keeps work) — does not roll back', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		try {
			let captured: Savepoint | undefined;
			{
				await using sp = await tx.savepoint();
				captured = sp;
			}  // dispose → release
			assert.equal(conn.rollbackToSavepoint.mock.callCount(), 0, 'disposal should not roll back');
			assert.equal(captured.state, 'released');
		} finally {
			await tx.rollback();
		}
	});

	test('await using sp after explicit rollback does not double-settle', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		try {
			{
				await using sp = await tx.savepoint();
				await sp.rollback();
			}  // dispose: already spent → no-op
			assert.equal(conn.rollbackToSavepoint.mock.callCount(), 1);
		} finally {
			await tx.rollback();
		}
	});

	test('rollback / release on a spent savepoint throws', async () => {
		const { sql } = makePool();
		const tx = await sql.transaction();
		try {
			const sp = await tx.savepoint();
			await sp.release();
			await assert.rejects(async () => { await sp.rollback(); }, StateError);
			await assert.rejects(async () => { await sp.release(); }, StateError);
		} finally {
			await tx.rollback();
		}
	});

	test('two savepoints have distinct names', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		try {
			const a = await tx.savepoint();
			const b = await tx.savepoint();
			assert.notEqual(a.name, b.name);
			assert.equal(conn.savepoint.mock.callCount(), 2);
		} finally {
			await tx.rollback();
		}
	});

	test('savepoint methods on a settled transaction throw', async () => {
		const { sql } = makePool();
		const tx = await sql.transaction();
		await tx.commit();
		await assert.rejects(async () => { await tx.savepoint(); }, StateError);
		await assert.rejects(async () => { await tx.rollbackSavepoint(); }, StateError);
		await assert.rejects(async () => { await tx.releaseSavepoint(); }, StateError);
	});
});

// ─── Savepoint stack — rolling back / releasing pops to the mark ───────────

describe('Transaction — savepoint stack', () => {
	test('rolling back to an earlier mark invalidates later marks', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		try {
			const sp1 = await tx.savepoint();
			const sp2 = await tx.savepoint();
			await sp1.rollback();  // ROLLBACK TO sp1 — discards everything after sp1, incl. sp2
			assert.deepEqual(conn.rollbackToSavepoint.mock.calls.map((call) => call.arguments[0]), [sp1.name]);
			assert.equal(sp1.state, 'rolled-back');
			assert.equal(sp2.state, 'rolled-back', 'sp2 should be invalidated by the earlier rollback');
			await assert.rejects(async () => { await sp2.rollback(); }, StateError);
		} finally {
			await tx.rollback();
		}
	});

	test('releasing an earlier mark drops later marks too (keeping work)', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		try {
			const sp1 = await tx.savepoint();
			const sp2 = await tx.savepoint();
			await sp1.release();
			assert.equal(conn.rollbackToSavepoint.mock.callCount(), 0);
			assert.equal(sp1.state, 'released');
			assert.equal(sp2.state, 'released', 'sp2 should be dropped along with sp1');
		} finally {
			await tx.rollback();
		}
	});

	test('tx.rollbackSavepoint() rolls back to the most-recent mark', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		try {
			await tx.savepoint();
			const sp2 = await tx.savepoint();
			await tx.rollbackSavepoint();  // no arg → most recent (sp2)
			assert.deepEqual(conn.rollbackToSavepoint.mock.calls.map((call) => call.arguments[0]), [sp2.name]);
		} finally {
			await tx.rollback();
		}
	});

	test('tx.rollbackSavepoint(name) targets a named mark', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		try {
			const sp1 = await tx.savepoint();
			await tx.savepoint();
			await tx.rollbackSavepoint(sp1.name);
			assert.deepEqual(conn.rollbackToSavepoint.mock.calls.map((call) => call.arguments[0]), [sp1.name]);
		} finally {
			await tx.rollback();
		}
	});

	test('tx.releaseSavepoint() releases the most-recent mark (no wire op)', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		try {
			await tx.savepoint();
			const sp2 = await tx.savepoint();
			await tx.releaseSavepoint();
			assert.equal(conn.rollbackToSavepoint.mock.callCount(), 0);
			assert.equal(sp2.state, 'released');
		} finally {
			await tx.rollback();
		}
	});

	test('tx.rollbackSavepoint() with no open savepoint throws', async () => {
		const { sql } = makePool();
		const tx = await sql.transaction();
		try {
			await assert.rejects(async () => { await tx.rollbackSavepoint(); }, StateError);
		} finally {
			await tx.rollback();
		}
	});

	test('tx.rollbackSavepoint(unknownName) throws', async () => {
		const { sql } = makePool();
		const tx = await sql.transaction();
		try {
			await tx.savepoint();
			await assert.rejects(async () => { await tx.rollbackSavepoint('sp_does_not_exist'); }, StateError);
		} finally {
			await tx.rollback();
		}
	});
});

// ─── Settling a transaction clears the savepoint stack in one wire op ──────

describe('Transaction — settling with open savepoints', () => {
	test('commit with open savepoints is one COMMIT (no per-savepoint cascade); marks kept+spent', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		const sp = await tx.savepoint();
		await tx.commit();
		assert.equal(conn.commit.mock.callCount(), 1);
		assert.equal(conn.rollbackToSavepoint.mock.callCount(), 0, 'there should be no cascade of savepoint rollbacks');
		assert.equal(sp.state, 'released', 'the savepoint work should be kept by the commit');
		await assert.rejects(async () => { await sp.rollback(); }, StateError);
	});

	test('rollback with open savepoints is one ROLLBACK (no cascade); marks spent', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		const sp = await tx.savepoint();
		await tx.rollback();
		assert.equal(conn.rollback.mock.callCount(), 1);
		assert.equal(conn.rollbackToSavepoint.mock.callCount(), 0, 'there should be no cascade of savepoint rollbacks');
		assert.equal(sp.state, 'rolled-back');
	});

	test('disposing a savepoint after its transaction settled is a forgiving no-op', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		const sp = await tx.savepoint();
		await tx.commit();
		await sp[Symbol.asyncDispose]();  // must not throw or hit the wire
		assert.equal(conn.rollbackToSavepoint.mock.callCount(), 0);
	});
});

// ─── Concurrency safety — finalisation guard + serialised control ops ──────
//
// The pinned connection serves one request at a time; `fakeConnection`
// with `detectOverlap` rejects overlapping wire ops so an un-serialised
// regression throws rather than passing silently. commit/rollback hold one
// finalisation promise so repeat or racing settles are idempotent and
// disposal never turns a commit into a rollback.

// Drain the microtask queue (one macrotask boundary) — lets every settled
// promise that *can* progress do so, so "did NOT run" assertions are sound.
const drain = (): Promise<void> => setImmediate();

describe('Transaction — concurrency safety', () => {
	test('parallel commit() calls issue exactly one COMMIT', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		await Promise.all([tx.commit(), tx.commit(), tx.commit()]);
		assert.equal(conn.commit.mock.callCount(), 1, 'exactly one COMMIT should reach the wire');
		assert.equal(tx.state, 'committed');
	});

	test('parallel rollback() calls issue exactly one ROLLBACK', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		await Promise.all([tx.rollback(), tx.rollback()]);
		assert.equal(conn.rollback.mock.callCount(), 1);
		assert.equal(tx.state, 'rolled-back');
	});

	test('commit() + rollback() in parallel — first call wins, one wire op', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		await Promise.all([tx.commit(), tx.rollback()]);  // commit issued first
		assert.equal(conn.commit.mock.callCount(), 1, 'commit (issued first) should win');
		assert.equal(conn.rollback.mock.callCount(), 0, 'there should be no rollback once a settle is in flight');
		assert.equal(tx.state, 'committed');
	});

	test('unawaited commit() + disposal does NOT roll back', async () => {
		const { sql, conn } = makePool();
		{
			await using tx = await sql.transaction();
			void tx.commit();  // not awaited — disposal must await it, not roll back
		}
		assert.equal(conn.commit.mock.callCount(), 1);
		assert.equal(conn.rollback.mock.callCount(), 0, 'disposal should not turn the commit into a rollback');
	});

	test('a query issued after an unawaited commit() is rejected (settling)', async () => {
		const { sql } = makePool();
		const tx = await sql.transaction();
		void tx.commit();  // settling — state still reads "open" until the wire lands
		assert.throws(() => tx`SELECT 1`, StateError, 'there should be no new work once a settle is in flight');
		await tx.commit();  // drain the in-flight commit
	});

	test('parallel savepoint() calls serialise into ordered, distinct marks', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		try {
			// No overlap thrown (the fake rejects overlapping wire ops): three
			// SAVEs land sequentially, in call order, with distinct names.
			const [a, b, c] = await Promise.all([
				tx.savepoint(),
				tx.savepoint(),
				tx.savepoint(),
			]);
			const savepointNames = conn.savepoint.mock.calls.map((call) => call.arguments[0]);
			assert.equal(savepointNames.length, 3);
			assert.equal(new Set([a.name, b.name, c.name]).size, 3, 'marks should be distinct');
			assert.deepEqual(savepointNames, [a.name, b.name, c.name]);
		} finally {
			await tx.rollback();
		}
	});

	test('commit() serialises behind an in-flight query (waits, no overlap)', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		const release = conn.holdNextExecute();
		const query = tx`SELECT 1`.run();   // enters the connection, held in flight
		await drain();                      // let the query reach the wire
		const committed = tx.commit();
		await drain();                      // give commit every chance to (wrongly) fire
		assert.equal(conn.commit.mock.callCount(), 0, 'commit should wait for the in-flight query');
		release();                          // let the query finish
		await query;
		await committed;
		assert.equal(conn.commit.mock.callCount(), 1, 'commit should run once the query settled');
		assert.equal(conn.execute.mock.callCount(), 1);
		assert.equal(tx.state, 'committed');
	});
});

// ─── The server ends the transaction ────────────────────────────────────────

describe('Transaction — ended by the server', { timeout: 5_000 }, () => {
	const deadlock = new QueryError('deadlock victim', { number: 1205, state: 1, severity: 13 });

	// A pool whose next query fails and rolls the transaction back.
	const makeAborting = () => {
		const made = makePool();
		const abortNext = (error: Error | null = deadlock): void => {
			made.conn.execute.mock.mockImplementationOnce(() => (async function* () {
				await Promise.resolve();
				made.conn.inTransaction = false;
				if (error !== null) throw error;
				yield { kind: 'done' } as const;
			})());
		};
		return { ...made, abortNext };
	};

	const isAborted = (err: unknown): boolean => {
		assert.ok(err instanceof TransactionError, 'the error should be a TransactionError');
		assert.equal(err.cause, deadlock, 'the cause should be the error that ended the transaction');
		return true;
	};

	test('later work and commit() reject with the server error as the cause', async () => {
		const { sql, conn, abortNext, release } = makeAborting();
		const tx = await sql.transaction();
		abortNext();
		await assert.rejects(() => tx`UPDATE t`.run(), deadlock);
		assert.equal(tx.state, 'aborted');
		await assert.rejects(async () => { await tx`INSERT t`.run(); }, isAborted);
		await assert.rejects(() => tx.savepoint(), isAborted);
		await assert.rejects(() => tx.commit(), isAborted);
		assert.equal(conn.execute.mock.callCount(), 1, 'the INSERT should not be sent in autocommit mode');
		assert.equal(conn.commit.mock.callCount(), 0, 'no COMMIT should be sent');
		assert.equal(release.mock.callCount(), 1, 'commit() should give the connection back');
	});

	test('rollback() and disposal succeed without a wire op', async () => {
		const { sql, conn, abortNext, release } = makeAborting();
		{
			await using tx = await sql.transaction();
			abortNext();
			await assert.rejects(() => tx`UPDATE t`.run(), deadlock);
		}
		assert.equal(conn.rollback.mock.callCount(), 0, 'no ROLLBACK should be sent');
		assert.equal(release.mock.callCount(), 1, 'disposal should give the connection back');
	});

	test('work queued before the failure is not sent', async () => {
		const { sql, conn, abortNext } = makeAborting();
		await using tx = await sql.transaction();
		abortNext();
		const [first, second] = await Promise.allSettled([tx`UPDATE t`.run(), tx`INSERT t`.run()]);
		assert.equal(first.status, 'rejected');
		assert.ok(second.status === 'rejected' && isAborted(second.reason));
		assert.equal(conn.execute.mock.callCount(), 1, 'the queued INSERT should not be sent');
	});

	test('a ROLLBACK in the SQL text aborts the transaction, with no cause', async () => {
		const { sql, abortNext } = makeAborting();
		await using tx = await sql.transaction();
		abortNext(null);
		await tx.unsafe('ROLLBACK').run();
		assert.equal(tx.state, 'aborted');
		await assert.rejects(() => tx.commit(), (err) => err instanceof TransactionError && err.cause === undefined);
	});

	test('a query on the ReservedConn that ends the transaction aborts it', async () => {
		const { sql, conn: backend, abortNext } = makeAborting();
		await using conn = await sql.acquire();
		await using tx = await conn.transaction();
		abortNext();
		await assert.rejects(() => conn`UPDATE t`.run(), deadlock);
		await assert.rejects(async () => { await tx`INSERT t`.run(); }, TransactionError);
		assert.equal(backend.execute.mock.callCount(), 1, 'the INSERT should not be sent');
	});

	test('a failed query that leaves the transaction open does not abort it', async () => {
		const { sql, conn } = makePool();
		const tx = await sql.transaction();
		// eslint-disable-next-line require-yield
		conn.execute.mock.mockImplementationOnce(() => (async function* () { throw new Error('duplicate key'); })());
		await assert.rejects(() => tx`INSERT t`.run(), /duplicate key/);
		assert.equal(tx.state, 'open');
		await tx.commit();
		assert.equal(tx.state, 'committed');
	});
});

// ─── Control ops that fail ──────────────────────────────────────────────────

describe('Transaction — failed BEGIN, COMMIT and ROLLBACK', { timeout: 5_000 }, () => {
	for (const op of ['commit', 'rollback'] as const) {
		test(`a failed ${op}() closes the connection instead of releasing it`, async () => {
			const { sql, conn, release, destroyConnection } = makePool();
			const failure = new TransactionError(`${op} failed`);
			conn[op === 'commit' ? 'failCommit' : 'failRollback'] = failure;
			const tx = await sql.transaction();
			await assert.rejects(() => tx[op](), failure);
			assert.equal(tx.state, 'aborted', 'the transaction should not stay open');
			assert.equal(destroyConnection.mock.callCount(), 1, 'the connection should be closed');
			assert.equal(release.mock.callCount(), 0, 'the connection should not go back to the pool');
		});
	}

	test('a failed rollback in disposal does not hide the error that ended the scope', async () => {
		const { sql, conn, destroyConnection } = makePool();
		conn.failRollback = new TransactionError('rollback failed');
		const original = new Error('from the caller');
		await assert.rejects(async () => {
			await using _tx = await sql.transaction();
			throw original;
		}, original);
		assert.equal(destroyConnection.mock.callCount(), 1, 'the connection should be closed');
	});

	test('a failed commit on a ReservedConn ends the ReservedConn', async () => {
		const { sql, conn: backend, release, destroyConnection } = makePool();
		backend.failCommit = new TransactionError('commit failed');
		await using conn = await sql.acquire();
		const tx = await conn.transaction();
		await assert.rejects(() => tx.commit(), /commit failed/);
		assert.equal(conn.released, true, 'nothing more should run on the connection');
		assert.throws(() => conn`SELECT 1`, StateError);
		assert.equal(destroyConnection.mock.callCount(), 1, 'the connection should be closed');
		assert.equal(release.mock.callCount(), 0, 'the connection should not go back to the pool');
	});

	test('a BEGIN that fails after the server began the transaction closes the connection', async () => {
		const { sql, conn, release, destroyConnection } = makePool();
		conn.beginTransaction.mock.mockImplementationOnce(async () => {
			conn.inTransaction = true;
			throw new TransactionError('connection timed out');
		});
		await assert.rejects(async () => { await sql.transaction(); }, /timed out/);
		assert.equal(destroyConnection.mock.callCount(), 1, 'the connection should be closed');
		assert.equal(release.mock.callCount(), 0, 'the connection should not go back to the pool');
	});

	test('a second transaction on a ReservedConn rejects and leaves the first one open', async () => {
		const { sql, conn: backend } = makePool();
		await using conn = await sql.acquire();
		const tx = await conn.transaction();
		await assert.rejects(async () => { await conn.transaction(); }, StateError);
		assert.equal(backend.beginTransaction.mock.callCount(), 1, 'the second BEGIN should not be sent');
		await tx.commit();
		assert.equal(tx.state, 'committed');
	});
});
