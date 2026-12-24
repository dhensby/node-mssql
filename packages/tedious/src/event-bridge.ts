/**
 * Bridge between tedious's event-emitter `Request` and core's
 * `AsyncIterable<ResultEvent>` Connection.execute() contract.
 *
 * The bridge is itself a typed `EventEmitter` — Node's `events.on()`
 * handles the queue, backpressure, and AbortSignal wiring for us, so
 * we don't hand-roll a producer-consumer queue. Translation from
 * tedious's event shape to core's `ResultEvent` happens in this class;
 * everything else (iteration, watermarks, signal abort) is built-in.
 *
 * Backpressure model: `events.on(bridge, 'data', { highWaterMark })`
 * calls `bridge.pause()` when its internal buffer fills and
 * `bridge.resume()` when it drains. We forward those to
 * `request.pause()` / `request.resume()`, which pause / resume reads
 * off the wire at the tedious layer.
 *
 * Iteration ends naturally when the bridge emits `'end'` (we wire that
 * to tedious's `requestCompleted` event) — the consumer side passes
 * `close: ['end']` to `events.on()` to opt in.
 *
 * Errors emitted on the bridge propagate as iterator throws; events
 * queued before the error still drain first (Node's `events.on()`
 * contract).
 *
 * Internal helper — not part of the public surface of
 * `@tediousjs/mssql-tedious`.
 */

import { EventEmitter } from 'node:events';
import type { ColumnMetadata, ResultEvent } from '@tediousjs/mssql-core';
import type { Request } from 'tedious';

export interface BridgeEvents {
	data: [ResultEvent]
	error: [Error]
	end: []
}

export class EventBridge extends EventEmitter<BridgeEvents> {
	readonly #request: Request;
	readonly #settled = Promise.withResolvers<void>();
	#completed = false;
	#destroyPromise: Promise<void> | null = null;

	constructor(request: Request) {
		super();
		this.#request = request;

		// Default `error` listener — Node's EventEmitter throws on
		// `emit('error')` when no listeners are attached. There's a
		// micro-window between `events.on()`'s consumer-break cleanup
		// (which removes its listeners) and our `destroy()` call (which
		// removes the bridge's listeners on the underlying Request). If
		// tedious fires `'error'` in that window, our Request listener
		// re-emits on the bridge, which would otherwise crash the process.
		// This noop is the safety net. Errors that matter to the consumer
		// are still delivered to events.on's listener during normal
		// iteration — that listener fires alongside this one — so the
		// noop doesn't swallow anything the user can observe.
		this.on('error', () => { /* swallow post-cleanup errors */ });

		// columnMetadata: emit a metadata ResultEvent. Default
		// `useColumnNames: false` gives the array form; we defend against
		// the keyed-object shape just in case the option ever flips.
		request.on('columnMetadata', (cols) => {
			if (!Array.isArray(cols)) return;
			const columns: ColumnMetadata[] = cols.map((c) => ({ name: c.colName }));
			this.emit('data', { kind: 'metadata', columns });
		});

		// row: each entry is `{ metadata, value }` under the default
		// option. Tedious types this listener as `any` because the shape
		// varies with `useColumnNames`.
		request.on('row', (row: { value: unknown }[] | unknown) => {
			if (!Array.isArray(row)) return;
			const values: unknown[] = row.map((c) => c.value);
			this.emit('data', { kind: 'row', values });
		});

		// `done` (sql-batch path) and `doneInProc` (statement-in-procedure
		// path) both mark a rowset boundary. tedious docs note `execSql`
		// may sometimes emit `doneInProc` instead of `done`, so we listen
		// for both. `doneProc` (procedure end) intentionally not handled
		// — it isn't a rowset boundary.
		const onRowsetEnd = (rowCount: number | undefined): void => {
			this.emit('data', { kind: 'rowsetEnd', rowsAffected: rowCount ?? 0 });
		};
		request.on('done', onRowsetEnd);
		request.on('doneInProc', onRowsetEnd);

		// Per-request error → iterator throw. `events.on()` flushes
		// buffered `'data'` events before propagating the throw, matching
		// the contract our V-3 hand-rolled bridge originally documented.
		request.on('error', (err: Error) => {
			this.emit('error', err);
		});

		// Tedious's `requestCompleted` is the natural-end signal — fires
		// after the last `done` / `doneInProc` regardless of success or
		// failure (cancel-ack also drives this). Map to `'end'`; consumers
		// of this bridge pass `close: ['end']` to `events.on()` to
		// terminate iteration. The `#completed` flag lets `destroy()`
		// short-circuit if the request already settled before destroy
		// was called.
		request.on('requestCompleted', () => {
			this.#completed = true;
			this.#settled.resolve();
			this.emit('end');
		});
	}

	// Surface a request error as an iterator throw. tedious delivers
	// SQL / request errors for `execSql` / `execSqlBatch` through the
	// request's *completion callback* — NOT an `'error'` event (that fires
	// only for `prepare`) — so `execute()` forwards the callback's error
	// here. Buffered `'data'` events still drain first (events.on's
	// contract); the throw then propagates. `requestCompleted` ('end')
	// fires right after, but the recorded error takes priority.
	fail(err: Error): void {
		this.emit('error', err);
	}

	// Add an event that tedious reports somewhere other than on the Request.
	push(event: ResultEvent): void {
		this.emit('data', event);
	}

	// `events.on()` calls these on the emitter when its internal buffer
	// hits the high / low watermarks. We forward to the underlying
	// `Request`, which pauses / resumes reads off the wire.
	pause(): void {
		this.#request.pause();
	}

	resume(): void {
		this.#request.resume();
	}

	// Cancel the in-flight request and detach our listeners.
	//
	// Awaits tedious's `requestCompleted` settlement before resolving —
	// this is load-bearing. The poolRunner's `await using pooled`
	// disposal fires only after this Promise resolves, so the connection
	// only returns to the pool once the cancel-ack has arrived. Without
	// this wait, `Connection.reset()` runs on top of an in-flight cancel
	// response and corrupts the connection for the next acquire.
	//
	// Idempotent — repeat calls return the stored Promise. Already-
	// settled fast path (`#completed === true`) skips the wait.
	destroy(): Promise<void> {
		if (this.#destroyPromise !== null) return this.#destroyPromise;
		this.#destroyPromise = (async () => {
			if (!this.#completed) {
				this.#request.cancel();
				// A promise of our own, not `once(this, 'end')`: tedious first
				// completes a cancelled request with an ECANCEL error, and
				// `once()` rejects on the first `'error'`.
				await this.#settled.promise;
			}
			this.#request.removeAllListeners();
			// Noop `error` listener — covers the (rare) case where tedious
			// emits a post-`requestCompleted` `error` on the Request,
			// which would otherwise crash the process via the Request's
			// own EventEmitter (`emit('error')` with no listeners throws).
			this.#request.on('error', () => { /* swallow post-cancel errors */ });
		})();
		return this.#destroyPromise;
	}
}
