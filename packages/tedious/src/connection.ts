/**
 * `TediousConnectionWrapper` — implements core's `Connection` driver
 * port (ADR-0010) on top of a `tedious.Connection`.
 *
 * `prepare` and `bulkLoad` are not implemented yet and reject.
 */

import { EventEmitter, on } from 'node:events';
import {
	ISOLATION_LEVEL,
	Request as TediousRequest,
	type Connection as TediousConnection,
} from 'tedious';
import {
	assertIsolationLevel,
	assertParameterName,
	type Connection,
	ConnectionError,
	type ConnectionEvents,
	type EnvChangeType,
	type ExecuteRequest,
	type IsolationLevel,
	type MssqlError,
	type ResultEvent,
	type TxOptions,
} from '@tediousjs/mssql-core';
import { EventBridge } from './event-bridge.js';
import { type ErrorContext, mapConnectError, mapQueryError, mapTransactionError } from './errors.js';
import { inferParameterType } from './parameter-types.js';

// Map core's lowercase ADR-0006 isolation level strings to tedious's
// numeric `ISOLATION_LEVEL` constants. Tedious's `ISOLATION_LEVEL` type
// is a generic `{ [key: string]: number }`, so each key access widens to
// `number | undefined` under strict TS — the bracket form with the
// non-null assertion is the cleanest way to express "these constants
// are guaranteed to exist". The keys are part of tedious's public API
// (export from `tedious`) so a missing constant would be a tedious
// breaking change, surfaced loudly by the TS error here.
const ISOLATION_LEVEL_MAP: Readonly<Record<IsolationLevel, number>> = {
	'read uncommitted': ISOLATION_LEVEL.READ_UNCOMMITTED!,
	'read committed': ISOLATION_LEVEL.READ_COMMITTED!,
	'repeatable read': ISOLATION_LEVEL.REPEATABLE_READ!,
	'snapshot': ISOLATION_LEVEL.SNAPSHOT!,
	'serializable': ISOLATION_LEVEL.SERIALIZABLE!,
};

const NOT_IMPLEMENTED = (method: string): Error =>
	new Error(`@tediousjs/mssql-tedious: ${method}() is not yet implemented.`);

// Internal buffer size for events.on() — events accumulate up to this
// count before backpressure kicks in (bridge.pause() → request.pause()).
// 25 is generous for typical row sizes; round-out can tune per-driver
// when real-workload traces are available.
const EXECUTE_HIGH_WATER_MARK = 25;

// SQL Server transaction and savepoint names: 1–32 characters from the identifier
// charset (start with a letter, `_`, `@`, or `#`; then letters / digits /
// `_` / `@` / `#` / `$`). The names reach the server inside the
// binary TDS Transaction Manager request, so they cannot inject SQL — but
// an out-of-spec name is rejected by the server, and a name longer than
// 127 chars overflows the protocol's one-byte length prefix. The kernel
// already generates safe names (`savepointName()`, ADR-0016); this is a
// defensive backstop at the wire boundary, independent of the caller or a
// future custom id generator.
const TRANSACTION_NAME = /^[A-Za-z_@#][A-Za-z0-9_@#$]*$/;

const assertTransactionName = (name: string): void => {
	if (name.length < 1 || name.length > 32 || !TRANSACTION_NAME.test(name)) {
		throw new TypeError(
			`Invalid transaction or savepoint name ${JSON.stringify(name)}: it must be ` +
				'1–32 characters from [A-Za-z0-9_@#$], starting with a letter, "_", "@", or "#".',
		);
	}
};

// The parts of tedious's `infoMessage` token that the port reports.
interface InfoToken {
	readonly number: number
	readonly state: number
	readonly class: number
	readonly message: string
	readonly serverName: string
	readonly procName: string
	readonly lineNumber: number
}

// PRINT arrives as message 0, and RAISERROR with a text (not a message
// number) as message 50000. The server reports severity 10 as class 0, so the
// class alone does not tell PRINT output from a message such as 5701
// ("Changed database context").
const RAISERROR_TEXT = 50000;

const toMessageEvent = (token: InfoToken): ResultEvent => {
	if (token.class === 0 && (token.number === 0 || token.number === RAISERROR_TEXT)) {
		return { kind: 'print', message: token.message };
	}
	return {
		kind: 'info',
		number: token.number,
		state: token.state,
		class: token.class,
		message: token.message,
		...(token.serverName ? { serverName: token.serverName } : {}),
		...(token.procName ? { procName: token.procName } : {}),
		lineNumber: token.lineNumber,
	};
};

type Settle = (err?: Error | null) => void;

export class TediousConnectionWrapper
	extends EventEmitter<ConnectionEvents>
	implements Connection
{
	readonly id: string;
	readonly #conn: TediousConnection;
	readonly #ended: Promise<void>;
	#closedByUser = false;
	#failure: MssqlError | undefined;

	constructor(conn: TediousConnection, id: string) {
		super();
		this.#conn = conn;
		this.id = id;

		// tedious reports a lost connection as `error` and then `end`. With no
		// `error` listener Node would throw it as an uncaught exception.
		conn.on('error', (err: Error) => {
			this.#failure ??= mapConnectError(err, { connectionId: id });
		});
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#ended = promise;
		conn.once('end', () => {
			resolve();
			if (this.#closedByUser) this.emit('close', { reason: 'user' });
			else if (this.#failure !== undefined) this.emit('close', { reason: 'error', error: this.#failure });
			else this.emit('close', { reason: 'remote' });
		});
	}

	// tedious keeps this from the server's own transaction notices, so it also
	// follows a rollback that no call here asked for.
	get inTransaction(): boolean {
		return this.#conn.inTransaction;
	}

	// tedious answers a request on a closed connection with a message about its
	// internal state machine. Say what happened instead.
	#assertUsable(): void {
		if (!this.#conn.closed && !this.#closedByUser) return;
		throw new ConnectionError('The connection is closed.', {
			connectionId: this.id,
			...(this.#failure !== undefined ? { cause: this.#failure } : {}),
		});
	}

	async *execute(req: ExecuteRequest, signal?: AbortSignal): AsyncGenerator<ResultEvent, void, undefined> {
		this.#assertUsable();
		const conn = this.#conn;

		// tedious delivers request / SQL errors for execSql / execSqlBatch
		// through this completion callback — NOT an `'error'` event (that
		// fires only for `prepare`). Forward it to the bridge so the
		// iterator throws; `requestCompleted` (emitted right after) still
		// drives the natural `'end'`.
		const request = new TediousRequest(req.sql, (err) => {
			if (err !== undefined && err !== null) bridge.fail(err);
		});
		const bridge = new EventBridge(request);

		// Bind parameters — vertical-slice inference (parameter-types.ts).
		// Round-out replaces this with the SqlType<T> system from ADR-0019.
		// tedious writes the names into the `sp_executesql` declaration, so
		// they are checked here whatever the kernel did.
		const params = req.params ?? [];
		for (const [i, p] of params.entries()) {
			const name = p.name ?? `p${i}`;
			assertParameterName(name);
			const inferred = inferParameterType(p.value, name);
			request.addParameter(name, inferred.type, inferred.value, inferred.options);
		}

		// `events.on` handles the queue, backpressure (via the bridge's
		// `pause` / `resume`), the AbortSignal, and natural termination
		// on `'end'` (via `close: ['end']`).
		//
		// It must be listening BEFORE the request is dispatched: tedious can
		// complete a request synchronously, and an error or `end` that nobody
		// hears would leave the consumer waiting for ever. It also throws for
		// a signal that has already aborted, so such a request is never sent.
		const onOptions: Parameters<typeof on>[2] = {
			highWaterMark: EXECUTE_HIGH_WATER_MARK,
			close: ['end'],
		};
		if (signal !== undefined) onOptions.signal = signal;
		const events = on(bridge, 'data', onOptions) as AsyncIterableIterator<[ResultEvent]>;
		const stopMessages = this.#forwardMessages(bridge);

		let dispatched = false;
		try {
			// Dispatch on whether the request has parameters:
			// - No params: send as a plain TDS batch via `execSqlBatch`.
			//   This preserves session-scoped state (temp tables, `SET`
			//   options) for callers that pin a connection via `sql.acquire`
			//   or a transaction. `execSql` (the parameterised path) wraps
			//   the statement in `sp_executesql`, which gives the inner
			//   statements their own batch scope — temp tables created
			//   inside don't survive the call (ADR-0006's pinned-scope
			//   contract relies on this distinction).
			// - With params: `execSql` uses `sp_executesql` for the
			//   parameter binding + plan-cache benefits.
			if (params.length === 0) conn.execSqlBatch(request);
			else conn.execSql(request);
			dispatched = true;

			for await (const [event] of events) yield event;
		} catch (err) {
			// A signal-abort propagates unmapped: the kernel owns
			// `AbortError` / `TimeoutError` and the `phase` stamp
			// (ADR-0013 / ADR-0017). Everything else is a tedious
			// native error to translate into the core taxonomy.
			if (signal?.aborted) throw err;
			throw mapQueryError(err, { connectionId: this.id });
		} finally {
			// `await` is load-bearing: `bridge.destroy()` waits for tedious's
			// cancel-ack (`requestCompleted`) before resolving. Without
			// this await the surrounding poolRunner's `await using pooled`
			// would fire its disposal — and `Connection.reset()` — while
			// tedious is still mid-cancel-response, corrupting the
			// connection state for the next acquire.
			// If the dispatch itself threw, there is nothing to wait for.
			if (dispatched) await bridge.destroy();
			stopMessages();
		}
	}

	// tedious emits messages and environment changes on the connection, not on
	// the request. One request runs at a time, so while it runs they are its own.
	#forwardMessages(bridge: EventBridge): () => void {
		const conn = this.#conn;
		const change = (type: EnvChangeType) => (newValue: string): void => {
			bridge.push({ kind: 'envChange', type, newValue });
		};
		const onInfo = (token: InfoToken): void => { bridge.push(toMessageEvent(token)); };
		const onDatabase = change('database');
		const onLanguage = change('language');
		const onCharset = change('charset');
		const onRollback = (): void => { change('rollbackTransaction')(''); };
		conn.on('infoMessage', onInfo);
		conn.on('databaseChange', onDatabase);
		conn.on('languageChange', onLanguage);
		conn.on('charsetChange', onCharset);
		// tedious's types have this event for `emit()` but not for `on()`.
		const emitter: EventEmitter = conn;
		emitter.on('rollbackTransaction', onRollback);
		return () => {
			conn.off('infoMessage', onInfo);
			conn.off('databaseChange', onDatabase);
			conn.off('languageChange', onLanguage);
			conn.off('charsetChange', onCharset);
			emitter.off('rollbackTransaction', onRollback);
		};
	}

	close(): Promise<void> {
		if (!this.#conn.closed) {
			this.#closedByUser = true;
			this.#conn.close();
		}
		return this.#ended;
	}

	reset(): Promise<void> {
		return this.#control(mapConnectError, (settle) => { this.#conn.reset(settle); });
	}

	ping(): Promise<void> {
		// Smallest valid round-trip. Round-out can switch to a TDS-level
		// keepalive when one is available cheaply; for now `SELECT 1`
		// is the portable answer.
		return this.#control(mapQueryError, (settle) => {
			this.#conn.execSql(new TediousRequest('SELECT 1', settle));
		});
	}

	// ─── Transactions ───────────────────────────────────────────────────
	//
	// Concurrency on a single connection is the kernel's responsibility (the
	// pinned queue used by `Transaction` serialises FIFO) — these calls are
	// not safe while a `Request` is in flight, but the kernel guarantees
	// they only run between requests.

	beginTransaction(opts?: TxOptions): Promise<void> {
		return this.#control(mapTransactionError, (settle) => {
			const level = opts?.isolationLevel;
			if (level !== undefined) assertIsolationLevel(level);
			if (opts?.name !== undefined) assertTransactionName(opts.name);
			this.#conn.beginTransaction(
				settle,
				opts?.name ?? '',
				level !== undefined ? ISOLATION_LEVEL_MAP[level] : undefined,
			);
		});
	}

	commit(): Promise<void> {
		return this.#control(mapTransactionError, (settle) => { this.#conn.commitTransaction(settle); });
	}

	rollback(): Promise<void> {
		return this.#control(mapTransactionError, (settle) => { this.#conn.rollbackTransaction(settle); });
	}

	savepoint(name: string): Promise<void> {
		return this.#control(mapTransactionError, (settle) => {
			assertTransactionName(name);
			this.#conn.saveTransaction(settle, name);
		});
	}

	// Tedious's `rollbackTransaction(callback, name)` rolls back to a named
	// savepoint; without the name it rolls back the entire transaction.
	rollbackToSavepoint(name: string): Promise<void> {
		return this.#control(mapTransactionError, (settle) => {
			assertTransactionName(name);
			this.#conn.rollbackTransaction(settle, name);
		});
	}

	async prepare(): Promise<{ id: string }> {
		throw NOT_IMPLEMENTED('prepare');
	}
	async bulkLoad(): Promise<{ rowsAffected: number }> {
		throw NOT_IMPLEMENTED('bulkLoad');
	}

	// Run one callback-style tedious operation as a Promise, with its error
	// translated by `map`. An exception from `op` itself — a rejected argument
	// — passes through as it is.
	async #control(
		map: (err: unknown, ctx: ErrorContext) => Error,
		op: (settle: Settle) => void,
	): Promise<void> {
		this.#assertUsable();
		await new Promise<void>((resolve, reject) => {
			op((err) => {
				if (err !== undefined && err !== null) reject(map(err, { connectionId: this.id }));
				else resolve();
			});
		});
	}
}
