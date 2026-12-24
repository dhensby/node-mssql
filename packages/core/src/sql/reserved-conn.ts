/**
 * `ReservedConn` and the `sql.acquire()` builder (ADR-0006).
 *
 * `sql.acquire()` returns a chainable {@link SqlAcquireBuilder} that —
 * on `await` — pins one connection from the pool for the lifetime of
 * the returned {@link ReservedConn}. The connection is held until the
 * caller releases it (explicitly via `.release()` or implicitly via
 * `await using`'s `Symbol.asyncDispose`); during that window every
 * query on the `ReservedConn` runs on the SAME underlying connection.
 *
 * Why a pinned scope exists — pool-bound queries (`sql\`...\``) aren't
 * guaranteed to land on the same connection across calls, so session-
 * scoped state (temp tables `#tmp`, `SET LANGUAGE`, `USE other_db`)
 * is unsafe across them. `sql.acquire()` is the explicit pin.
 *
 * Concurrency — the underlying TDS connection only serves one in-
 * flight request at a time. The {@link ReservedConn}'s pinned runner
 * serialises concurrent calls FIFO so `Promise.all([conn\`q1\`,
 * conn\`q2\`])` always works (per ADR-0006), the second query runs
 * immediately after the first settles. A failing query does NOT
 * poison the queue — the next one proceeds on the same connection.
 *
 * Lifecycle — `release()` returns the connection to the pool, after
 * which any further query throws `StateError`. `release()` is
 * idempotent. `Symbol.asyncDispose` calls `release()`.
 */

import type { Connection, ExecuteRequest, IsolationLevel, ResultEvent } from '../driver/index.js';
import { StateError } from '../errors/index.js';
import type { PooledConnection } from '../pool/index.js';
import type { RequestRunner } from '../query/index.js';
import { makeSqlTag, type SqlTag } from './tag.js';
import {
	DEFAULT_ISOLATION_LEVEL,
	makeReservedTransactionBuilder,
	type SqlTransactionBuilder,
} from './transaction.js';

const RELEASED =
	'ReservedConn has been released. Calling a tag on a released connection is not allowed.';

const SIGNAL_AFTER_START =
	'signal() called on an in-flight or settled acquire — set the signal before awaiting the builder.';

/**
 * A connection pinned for the lifetime of an `await using` (or until
 * an explicit `.release()`). Inherits the base {@link SqlTag} surface
 * (callable + `.unsafe`), adds `.transaction()` (a transaction on the
 * held connection), and release-related lifecycle.
 *
 * Does NOT carry `.acquire` — nested acquires on a pinned connection
 * make no sense (the connection is already pinned). Compare with
 * {@link PoolBoundSqlTag} which adds `.acquire` to the base.
 */
export interface ReservedConn extends SqlTag, AsyncDisposable {
	/**
	 * Open a transaction on the reserved connection. Same
	 * {@link SqlTransactionBuilder} shape as `sql.transaction()`; the
	 * transaction runs on the connection this `ReservedConn` holds and
	 * does not return it to the pool on commit/rollback (the
	 * `ReservedConn` owns the connection — release it yourself).
	 */
	transaction(): SqlTransactionBuilder
	release(): Promise<void>
	readonly released: boolean
}

/**
 * Lazily-evaluated builder returned by `sql.acquire()`. Awaitable via
 * `then` (resolves to the `ReservedConn` after `pool.acquire()`
 * settles); chainable `.signal(s)` configures the abort signal that
 * propagates to the pool's acquire wait.
 *
 * `signal()` must be called BEFORE the builder is awaited — the
 * acquire fires on the first `then()` and configuration after that
 * is a logic error.
 */
export interface SqlAcquireBuilder extends PromiseLike<ReservedConn> {
	signal(signal: AbortSignal): SqlAcquireBuilder
}

/**
 * Build a {@link SqlAcquireBuilder} over a pool's `acquire` function.
 *
 * The acquire is lazy — `pool.acquire()` runs only on the first
 * `then()` (i.e. when the builder is awaited), so chained config
 * (`.signal()`) all applies before any wire work happens.
 */
export function makeAcquireBuilder(
	acquire: (signal?: AbortSignal) => Promise<PooledConnection>,
	defaultIsolationLevel: IsolationLevel = DEFAULT_ISOLATION_LEVEL,
): SqlAcquireBuilder {
	let abortSignal: AbortSignal | undefined;
	let started: Promise<ReservedConn> | undefined;

	const start = (): Promise<ReservedConn> => {
		if (started !== undefined) return started;
		started = (async () => {
			const pooled = await acquire(abortSignal);
			return makeReservedConn(pooled, defaultIsolationLevel);
		})();
		return started;
	};

	const builder: SqlAcquireBuilder = {
		signal(s) {
			if (started !== undefined) {
				throw new StateError(SIGNAL_AFTER_START);
			}
			abortSignal = s;
			return builder;
		},
		then(onFulfilled, onRejected) {
			return start().then(onFulfilled, onRejected);
		},
	};
	return builder;
}

/**
 * Wrap a {@link PooledConnection} as a {@link ReservedConn}. Internal —
 * users get one of these via `sql.acquire()`.
 */
export function makeReservedConn(
	pooled: PooledConnection,
	defaultIsolationLevel: IsolationLevel = DEFAULT_ISOLATION_LEVEL,
): ReservedConn {
	let released = false;
	// One guard for the whole scope: the tag's callable + `.unsafe` (baked in
	// by makeSqlTag) and `.transaction()` all reject once released. The queue
	// checks it too, so nothing that was still waiting — or that belongs to a
	// transaction opened on this connection — reaches a connection that the
	// pool may already have given to someone else.
	const guard = (): void => {
		if (released) throw new StateError(RELEASED);
	};
	const pinned = pinnedConnection(pooled.connection, guard);

	const settle = async (how: () => Promise<void>): Promise<void> => {
		if (released) return;
		released = true;
		await how();
	};

	const conn = makeSqlTag(pinned.runner, guard) as ReservedConn;
	conn.transaction = function transaction(): SqlTransactionBuilder {
		guard();
		// Share the reserved connection's FIFO queue (runner + exclusive) so
		// transaction queries and control ops serialise with bare reserved-
		// connection queries on the one queue; the transaction's settle does
		// not release the connection (the ReservedConn owns it).
		// If a COMMIT or ROLLBACK fails, the connection may still have the
		// transaction open, so the scope ends and the connection is closed.
		return makeReservedTransactionBuilder(
			pooled.connection,
			pinned,
			() => settle(() => pooled.destroy()),
			defaultIsolationLevel,
		);
	};
	conn.release = function release(): Promise<void> {
		return settle(() => pooled.release());
	};
	conn[Symbol.asyncDispose] = function dispose(): Promise<void> {
		return conn.release();
	};
	Object.defineProperty(conn, 'released', {
		get() { return released; },
	});
	return conn;
}

/**
 * A single pinned {@link Connection} with FIFO-serialised access. TDS
 * serves only one in-flight request per connection, so *every* operation
 * shares one queue: tag queries via {@link PinnedConnection.runner} and
 * transaction control ops (BEGIN / COMMIT / ROLLBACK / SAVE / ROLLBACK TO)
 * via {@link PinnedConnection.exclusive}. Each waits for the previous to
 * settle; none overlaps another.
 *
 * A failing operation does NOT poison the queue — each barrier only ever
 * resolves, whether its operation succeeded or failed, and the next one
 * proceeds cleanly. A query that is cancelled while it waits rejects at
 * once instead of waiting for the operations ahead of it.
 */
export interface PinnedConnection {
	/** FIFO-serialised {@link RequestRunner} for tag queries. */
	readonly runner: RequestRunner
	/**
	 * Run a control op exclusively on the pinned connection — after every
	 * prior queued operation settles, blocking subsequent ones until it
	 * resolves. The transaction scope routes its wire control ops through
	 * here so a `COMMIT` / `SAVE` / `ROLLBACK` never overlaps a query or
	 * one another.
	 */
	exclusive<T>(op: () => Promise<T>): Promise<T>
	/**
	 * A view of the same queue with one more check, which runs when an
	 * operation's turn comes. The transaction scope uses it to refuse work
	 * that was queued before the transaction ended.
	 */
	scope(guard: () => void): PinnedConnection
}

/**
 * Build a {@link PinnedConnection} over one {@link Connection}. Exported
 * (rather than file-private) so the transaction / savepoint scopes — which
 * also pin one connection for their duration — share the same FIFO queue
 * rather than re-implementing it.
 *
 * `guard`, when given, runs when an operation's turn comes and may throw to
 * refuse it. {@link PinnedConnection.scope} adds another.
 */
export function pinnedConnection(connection: Connection, guard?: () => void): PinnedConnection {
	let lastSettled: Promise<void> = Promise.resolve();

	// Reserve the next slot in the FIFO chain: capture the predecessor to
	// await, publish a fresh barrier for the successor, and return the `done`
	// that releases it. Shared by `runner.run` (queries) and `exclusive`
	// (control ops) so both interleave on the one queue.
	const reserve = (): { prev: Promise<void>; done: () => void } => {
		const prev = lastSettled;
		const { promise, resolve } = Promise.withResolvers<void>();
		lastSettled = promise;
		return { prev, done: resolve };
	};

	const view = (check: () => void): PinnedConnection => ({
		runner: {
			run(req: ExecuteRequest, signal?: AbortSignal): AsyncIterable<ResultEvent> {
				const { prev, done } = reserve();
				return (async function* () {
					let ourTurn = false;
					try {
						await waitForTurn(prev, signal);
						ourTurn = true;
						check();
						yield* connection.execute(req, signal);
					} finally {
						// Cancelled while queued: the connection is still busy, so
						// the next operation must go on waiting for `prev`.
						if (ourTurn) done();
						else void prev.then(done);
					}
				})();
			},
		},
		async exclusive<T>(op: () => Promise<T>): Promise<T> {
			const { prev, done } = reserve();
			try {
				await prev;
				check();
				return await op();
			} finally {
				done();
			}
		},
		scope: (extra) => view(() => { check(); extra(); }),
	});
	return view(guard ?? (() => { /* no check */ }));
}

// Wait for the previous operation, or reject as soon as `signal` aborts.
// Without this, cancelling a queued query would wait for the query ahead of
// it — and never settle if the caller is itself reading that query's rows.
function waitForTurn(prev: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
	if (signal === undefined) return prev;
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const onAbort = (): void => { reject(signal.reason); };
	if (signal.aborted) onAbort();
	else signal.addEventListener('abort', onAbort, { once: true });
	void prev.then(resolve);
	return promise.finally(() => { signal.removeEventListener('abort', onAbort); });
}
