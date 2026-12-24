/**
 * `ResultStream` — the result-stream collector behind `Query<T>`
 * (ADR-0006 / ADR-0007 / ADR-0008 / ADR-0023).
 *
 * Drives a {@link RequestRunner} exactly once and owns everything about
 * consuming that single event stream:
 *
 * - {@link ResultStream.events} is the one internal generator that drives
 *   the runner. It accumulates trailer data into the trailer and yields
 *   each `ResultEvent`. The `Query` handle's row terminals and `Rowsets`
 *   both consume it; trailer accumulation is automatic regardless of which
 *   consumer drives.
 * - {@link ResultStream.columns} resolves the FIRST rowset's column
 *   metadata. Called before any terminal, it runs a "shape-only pump" that
 *   pulls events into a lookahead buffer until the first metadata token,
 *   then leaves the runner iterator paused (driver-level backpressure holds
 *   the connection) until a terminal continues consumption or `cancel()`
 *   releases. Called after / concurrently with a terminal, it resolves when
 *   metadata flows through the shared stream.
 * - {@link ResultStream.meta} snapshots the trailer; {@link ResultStream.terminated}
 *   reports whether the stream has settled. The handle decides whether a
 *   read is legal (its `.meta()` throws before termination).
 * - {@link ResultStream.cancel} aborts the in-flight runner via an internal
 *   AbortController (composed with the consumer signal) and awaits the
 *   runner's full termination before resolving — load-bearing for the
 *   cancel-then-settle ordering (ADR-0023): the surrounding poolRunner's
 *   `await using pooled` disposal must not release the connection until the
 *   driver has settled the cancel response, otherwise `Connection.reset()`
 *   runs on top of an unsettled cancel. An abort ends the runner even when
 *   no read is pending: a consumer that is busy between rows leaves the
 *   generators parked at `yield`, where the signal alone wakes nothing.
 *
 * It yields RAW `ResultEvent`s — row shaping (object vs `.raw()` tuple) and
 * single-consumption gating live in the `Query` handle and in `Rowsets`,
 * both of which consume `events()`. The collector throws no domain errors:
 * stream errors propagate through `events()`; the public `StateError`s
 * (already-consumed / disposed / meta-before-termination) are the handle's.
 */

import type { ColumnMetadata, ExecuteRequest, ResultEvent } from '../driver/index.js';
import { AbortError, abortErrorFromSignal, TimeoutError } from '../errors/index.js';
import type { EnvChange, InfoMessage, QueryMeta } from './meta.js';
import type { RequestRunner } from './runner.js';
import { setOwn } from './shape-row.js';

// Internal mutable trailer accumulator. Public `QueryMeta` is the readonly
// view returned from `.meta()` / `.result()` / `.run()`.
interface MutableTrailer {
	rowsAffected: number
	rowsAffectedPerStatement: number[]
	info: InfoMessage[]
	print: string[]
	envChanges: EnvChange[]
	output: Record<string, unknown>
	returnValue: number | undefined
	completed: boolean
}

const createTrailer = (): MutableTrailer => ({
	rowsAffected: 0,
	rowsAffectedPerStatement: [],
	info: [],
	print: [],
	envChanges: [],
	output: {},
	returnValue: undefined,
	completed: false,
});

// `MutableTrailer` is structurally compatible with `QueryMeta` (mutable
// arrays / object widen to readonly variants); cast keeps things
// allocation-free per `.meta()` call. Snapshotting would be defensive but
// the trailer is trusted internal state — once terminated, no further
// updates run.
const snapshotMeta = <O>(t: MutableTrailer): QueryMeta<O> =>
	t as unknown as QueryMeta<O>;

export class ResultStream {
	readonly #runner: RequestRunner;
	readonly #request: ExecuteRequest;
	readonly #signal: AbortSignal | undefined;

	#terminated = false;
	readonly #trailer: MutableTrailer = createTrailer();

	// Internal controller for `cancel()` to abort the in-flight runner
	// stream. Lazily allocated — a stream that never fires a terminal
	// doesn't pay for an `AbortController` it'll never use.
	#ownAbortController: AbortController | null = null;
	// Cached composite signal — the union of the consumer-supplied signal
	// and the own controller's signal. Built on first `#composedSignal()`.
	#compositeSignal: AbortSignal | undefined;

	// Resolves when the runner stream fully terminates (`#streamEvents`
	// `finally` or shape pump's end / error / cancel). `cancel()` awaits
	// this so it doesn't resolve until the runner has settled — load-bearing
	// for the connection-release ordering: the surrounding poolRunner's
	// `await using pooled` disposal must not fire until the driver has
	// settled the cancel response, otherwise `Connection.reset()` runs on
	// top of an unsettled cancel.
	#terminationPromise: Promise<void> | null = null;
	#terminationResolve: (() => void) | null = null;
	// Detaches the abort listener that ends the runner. Set while a runner
	// iterator is live, so a long-lived consumer signal doesn't retain
	// finished streams.
	#detachAbort: (() => void) | null = null;
	// Whether the runner has produced any event. Decides the `phase` of an
	// abort error: before the first event we can't tell if the server had
	// started on the request.
	#responded = false;
	// The error a cancelled stream settles with. Built once, so every
	// surface (terminal, `columns()`) rejects with the same object.
	#abortError: AbortError | TimeoutError | null = null;

	// Single shared runner iterator — both the shape-only pump (for
	// `columns()`) and the row-terminal stream consumer pull from this.
	// Lazy-init on first pull.
	#runnerIter: AsyncIterator<ResultEvent> | null = null;

	// Events pulled by the shape-only pump (when `columns()` runs alone) but
	// not yet handed to a terminal. The terminal drains this before
	// continuing from `#runnerIter`.
	#lookahead: ResultEvent[] = [];

	// Stored stream-level error. The shape-only pump catches errors here so
	// a terminal called later can re-throw them. Also set by `#streamEvents`'s
	// catch so a `columns()` call after a failed terminal can reject promptly.
	#streamError: Error | null = null;

	// Shape pump's run promise — non-null while it's in flight or after it
	// has settled. Terminals await this so the lookahead is fully populated
	// before they drain.
	#shapePumpPromise: Promise<void> | null = null;

	// Captured-once first-rowset columns. Returned by `columns()` and
	// resolved internally by `#observeEvent` when metadata arrives during
	// normal terminal consumption.
	#firstColumns: readonly ColumnMetadata[] | null = null;
	#columnsPromise: Promise<readonly ColumnMetadata[]> | null = null;
	#columnsResolve: ((cols: readonly ColumnMetadata[]) => void) | null = null;
	#columnsReject: ((err: unknown) => void) | null = null;

	// Set the moment a terminal claims the stream (`events()` called). Tells
	// `columns()` whether a terminal is already driving — if so it waits for
	// that consumer to observe metadata instead of starting a shape pump.
	#consuming = false;

	constructor(runner: RequestRunner, request: ExecuteRequest, signal?: AbortSignal) {
		this.#runner = runner;
		this.#request = request;
		this.#signal = signal;
	}

	get terminated(): boolean {
		return this.#terminated;
	}

	// Snapshot the accumulated trailer. The handle gates legality (its
	// public `.meta()` throws before termination); this is the raw read.
	meta<O = Record<string, never>>(): QueryMeta<O> {
		return snapshotMeta<O>(this.#trailer);
	}

	/**
	 * The single consuming drive. Marks the stream terminal-consumed
	 * synchronously — so a racing {@link ResultStream.columns} sees a
	 * terminal is driving and waits for it rather than starting a shape pump
	 * — and returns the event generator. Called at most once: the handle's
	 * single-consumption gate ensures only one terminal drives.
	 */
	events(): AsyncIterable<ResultEvent> {
		this.#consuming = true;
		return this.#streamEvents();
	}

	/**
	 * Resolve the column metadata for the FIRST rowset (ADR-0007).
	 *
	 * Locked to the first rowset — multiple calls return the same Promise.
	 * If a terminal is already driving, the returned Promise resolves when
	 * metadata flows through the shared stream (or immediately if seen). If
	 * not, this kicks off a "shape-only pump" that pulls events until the
	 * first metadata token, then pauses the runner iterator — driver-level
	 * backpressure holds the connection until either a terminal continues
	 * consumption or `cancel()` releases.
	 *
	 * Resolves to `[]` if the stream ends without metadata (e.g. pure DML);
	 * rejects with the stream error if it errors before metadata. The
	 * disposed-Query check lives in the handle.
	 */
	columns(): Promise<readonly ColumnMetadata[]> {
		// Already-resolved fast path.
		if (this.#firstColumns !== null) {
			return Promise.resolve(this.#firstColumns);
		}
		// Cached pending promise.
		if (this.#columnsPromise !== null) {
			return this.#columnsPromise;
		}
		// Stream already terminated without metadata — settle synchronously.
		// Either a terminal drained without ever seeing metadata (resolve [])
		// or it errored before metadata (reject with the error).
		if (this.#terminated) {
			if (this.#streamError !== null) {
				return Promise.reject(this.#streamError);
			}
			this.#firstColumns = [];
			return Promise.resolve(this.#firstColumns);
		}
		// Set up the pending Promise and (if no terminal is driving) kick off
		// the shape-only pump.
		const { promise, resolve, reject } = Promise.withResolvers<readonly ColumnMetadata[]>();
		this.#columnsPromise = promise;
		this.#columnsResolve = resolve;
		this.#columnsReject = reject;
		if (!this.#consuming && this.#shapePumpPromise === null) {
			this.#shapePumpPromise = this.#runShapePump();
		}
		return this.#columnsPromise;
	}

	/**
	 * Abort the in-flight stream (or pre-arm the abort if no terminal has
	 * driven yet — the next `events()` sees an already-aborted signal). The
	 * handle's `.cancel()` / `.dispose()` both route here.
	 *
	 * Awaits full runner-stream termination before resolving — load-bearing
	 * for the cancel-then-settle ordering (see the class doc). Idempotent.
	 */
	async cancel(): Promise<void> {
		if (this.#ownAbortController === null) {
			this.#ownAbortController = new AbortController();
		}
		if (!this.#ownAbortController.signal.aborted) {
			// Runs `#endRunner` synchronously when a stream is in flight.
			this.#ownAbortController.abort();
		}

		// Await full runner-stream termination if a stream is in flight. This
		// is load-bearing — without the wait, the surrounding poolRunner's
		// `await using pooled` disposal would fire while the runner is still
		// settling (e.g. tedious mid-cancel-response), and `Connection.reset()`
		// would corrupt the connection for the next acquire. See ADR-0023's
		// cancel-then-settle ordering.
		if (this.#terminationPromise !== null && !this.#terminated) {
			await this.#terminationPromise;
		}
	}

	// ─── Internal: shared stream consumption + trailer accumulation ──────

	// Composite signal for the runner — union of the consumer-supplied
	// signal and our own controller. Either source firing aborts the runner.
	// Lazily built on first stream start.
	#composedSignal(): AbortSignal {
		if (this.#compositeSignal !== undefined) return this.#compositeSignal;
		if (this.#ownAbortController === null) {
			this.#ownAbortController = new AbortController();
		}
		this.#compositeSignal = this.#signal !== undefined
			? AbortSignal.any([this.#signal, this.#ownAbortController.signal])
			: this.#ownAbortController.signal;
		return this.#compositeSignal;
	}

	// End the runner on abort, whether or not a read is pending. `return()`
	// on an async generator parked at `yield` runs its `finally` chain at
	// once (poolRunner's release; tedious's cancel and its ack). When a read
	// is pending the call queues behind it, and the read itself rejects
	// through the signal the runner was given.
	async #endRunner(iter: AsyncIterator<ResultEvent>): Promise<void> {
		try {
			await iter.return?.();
		} catch {
			// Best-effort — cleanup errors are not actionable here.
		}
		if (this.#terminated) return;
		this.#recordError(this.#cancelledError());
		this.#markTerminated();
	}

	#cancelledError(): AbortError | TimeoutError {
		// `#composedSignal()` always returns a signal once a stream has run.
		return (this.#abortError ??= abortErrorFromSignal(
			this.#composedSignal()!,
			{ phase: this.#responded ? 'response' : 'dispatch' },
		));
	}

	// The kernel owns the abort errors (ADR-0013 / ADR-0017): whatever the
	// driver threw because of the abort, the consumer sees `AbortError` or
	// `TimeoutError`. An abort error that a lower layer already stamped with
	// a more exact phase (the pool's `pool-acquire`) is kept.
	#settledError(err: unknown): Error {
		if (this.#compositeSignal?.aborted !== true) return err as Error;
		if (err instanceof AbortError || err instanceof TimeoutError) return err;
		return this.#cancelledError();
	}

	// Store the error so that a later terminal or `columns()` call settles
	// promptly, and reject a `columns()` call still waiting for metadata.
	#recordError(err: Error): void {
		this.#streamError ??= err;
		if (this.#firstColumns === null) {
			this.#columnsReject?.(err);
			this.#columnsResolve = null;
			this.#columnsReject = null;
		}
	}

	// Lazy-initialise the shared runner iterator + termination promise. Both
	// the shape pump and `#streamEvents` go through this, so the iterator is
	// allocated exactly once and the termination promise is paired with its
	// lifetime.
	#ensureRunnerIter(): AsyncIterator<ResultEvent> {
		if (this.#runnerIter !== null) return this.#runnerIter;
		const signal = this.#composedSignal();
		const iter = this.#runner.run(this.#request, signal)[Symbol.asyncIterator]();
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#terminationPromise = promise;
		this.#terminationResolve = resolve;
		this.#runnerIter = iter;
		const onAbort = (): void => { void this.#endRunner(iter); };
		signal.addEventListener('abort', onAbort, { once: true });
		this.#detachAbort = () => { signal.removeEventListener('abort', onAbort); };
		return iter;
	}

	#markTerminated(): void {
		if (this.#terminated) return;
		this.#terminated = true;
		this.#detachAbort?.();
		this.#terminationResolve?.();
	}

	// Apply per-event side effects (trailer accumulation; first-rowset
	// columns capture). Called on every event consumed from the runner
	// regardless of which path (shape pump or terminal) drove it.
	#observeEvent(event: ResultEvent): void {
		this.#responded = true;
		this.#updateTrailer(event);
		if (event.kind === 'metadata' && this.#firstColumns === null) {
			this.#firstColumns = event.columns;
			this.#columnsResolve?.(event.columns);
			this.#columnsResolve = null;
			this.#columnsReject = null;
		}
	}

	// Shape-only pump for `columns()`. Pulls events into the lookahead buffer
	// until the FIRST metadata token (or end-of-stream / error), then stops
	// calling `iter.next()` — the iterator is left paused; driver-level
	// backpressure holds the connection until either a terminal continues
	// consumption or `cancel()` releases it.
	async #runShapePump(): Promise<void> {
		const iter = this.#ensureRunnerIter();
		try {
			while (true) {
				const { value, done } = await iter.next();
				if (done) {
					if (this.#compositeSignal?.aborted === true) throw this.#cancelledError();
					// Stream ended without metadata — DML query, etc.
					if (this.#firstColumns === null) {
						this.#firstColumns = [];
						this.#columnsResolve?.([]);
						this.#columnsResolve = null;
						this.#columnsReject = null;
					}
					this.#trailer.completed = true;
					this.#markTerminated();
					return;
				}
				this.#observeEvent(value);
				this.#lookahead.push(value);
				if (value.kind === 'metadata') {
					// First metadata seen — `#observeEvent` has resolved the
					// columns promise. Stop pulling; the iterator is left paused
					// for a terminal to resume (or for `cancel()` to release).
					return;
				}
			}
		} catch (err) {
			this.#recordError(this.#settledError(err));
			this.#markTerminated();
		}
	}

	// Driver-stream consumer. Drains the shape-pump lookahead first (if any),
	// then continues from the shared runner iterator. Marks the stream terminated in
	// `finally` so abnormal exits (consumer break, runner error) still mark
	// the stream terminated for `.meta()` access. `completed` is set only on
	// natural drain.
	async *#streamEvents(): AsyncIterable<ResultEvent> {
		// 1. Wait for any in-flight shape pump to finish — it owns the
		//    iterator until then. Errors from the pump are stored on
		//    `#streamError`, not thrown here, so the pump's promise always
		//    settles cleanly.
		if (this.#shapePumpPromise !== null) {
			await this.#shapePumpPromise;
		}
		// 2. If no shape pump set up the runner iter / termination promise,
		//    do it now (the no-`columns()` fast path).
		this.#ensureRunnerIter();
		try {
			// 3. Re-throw the shape pump's stored error before yielding
			//    anything — the terminal sees the failure exactly as if it had
			//    been consuming the stream itself.
			if (this.#streamError !== null) {
				throw this.#streamError;
			}
			// 4. Drain the lookahead buffer first so the terminal sees events
			//    in arrival order.
			if (this.#lookahead.length > 0) {
				const buffered = this.#lookahead;
				this.#lookahead = [];
				for (const event of buffered) {
					yield event;
					// The consumer may have cancelled while it held the event.
					if (this.#compositeSignal?.aborted === true) throw this.#cancelledError();
				}
			}
			// 5. Continue pulling from the shared iterator.
			const iter = this.#ensureRunnerIter();
			while (true) {
				const { value, done } = await iter.next();
				if (done) {
					// An ended runner is not a complete result if the stream was
					// aborted: `#endRunner` closes it early, and a driver may
					// end normally after a cancel. Never report that as success.
					if (this.#compositeSignal?.aborted === true) throw this.#cancelledError();
					break;
				}
				this.#observeEvent(value);
				yield value;
			}
			this.#trailer.completed = true;
		} catch (err) {
			const settled = this.#settledError(err);
			this.#recordError(settled);
			throw settled;
		} finally {
			// If `columns()` was awaited but the stream ended without metadata
			// and without error, resolve with `[]`.
			if (
				this.#firstColumns === null
				&& this.#columnsResolve !== null
				&& this.#streamError === null
			) {
				this.#firstColumns = [];
				this.#columnsResolve([]);
				this.#columnsResolve = null;
				this.#columnsReject = null;
			}
			// Propagate cleanup to the shared runner iterator. The manual
			// `iter.next()` loop above doesn't get the automatic `iter.return()`
			// that `for await ... of` would emit on abnormal exits — we call it
			// ourselves so the runner's `try/finally` (poolRunner's `await using
			// pooled` → release; tedious's `bridge.destroy()` → cancel-ack
			// settle) fires when the consumer breaks out of `for await`, when
			// the row layer throws (e.g. `MultipleRowsetsError`), or when any
			// downstream observer throws. Natural drain exhausted the iterator
			// already (`done: true`), so this is a no-op there. Cleanup errors
			// are swallowed — by the time we're here, the consumer has already
			// seen its terminal value (returned rows, threw, or completed).
			if (this.#runnerIter !== null) {
				try {
					await this.#runnerIter.return?.();
				} catch {
					// Swallow — runner cleanup errors are not actionable here.
				}
			}
			// Only now has the runner released its connection, so only now may
			// a concurrent `cancel()` resolve.
			this.#markTerminated();
		}
	}

	#updateTrailer(event: ResultEvent): void {
		const t = this.#trailer;
		switch (event.kind) {
			case 'rowsetEnd':
				t.rowsAffected += event.rowsAffected;
				t.rowsAffectedPerStatement.push(event.rowsAffected);
				return;
			case 'output':
				setOwn(t.output, event.name, event.value);
				return;
			case 'returnValue':
				t.returnValue = event.value;
				return;
			case 'info': {
				const msg: InfoMessage = {
					number: event.number,
					state: event.state,
					class: event.class,
					message: event.message,
					...(event.serverName !== undefined ? { serverName: event.serverName } : {}),
					...(event.procName !== undefined ? { procName: event.procName } : {}),
					...(event.lineNumber !== undefined ? { lineNumber: event.lineNumber } : {}),
				};
				t.info.push(msg);
				return;
			}
			case 'print':
				t.print.push(event.message);
				return;
			case 'envChange':
				t.envChanges.push({
					type: event.type,
					...(event.oldValue !== undefined ? { oldValue: event.oldValue } : {}),
					newValue: event.newValue,
				});
				return;
			// metadata / row / done aren't trailer events — ignored here.
		}
	}
}
