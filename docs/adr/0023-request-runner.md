# ADR-0023: `RequestRunner` — connection acquisition for `Query<T>`

- **Status:** Accepted
- **Date:** 2026-05-06 (accepted 2026-12-24)
- **Deciders:** @dhensby

## Context

[ADR-0006](0006-queryable-api.md) settles `Query<T>` as the user-facing object every terminal hangs off, [ADR-0008](0008-query-lifecycle-and-disposal.md) settles its lifecycle (lazy until terminal, single-consumption, cancel on dispose), and [ADR-0011](0011-pool-port.md) settles the `Pool` port. None of them specify **how `Query<T>` actually gets a `Connection`** when a terminal fires. The shape of that acquisition step varies by scope:

- **Pool-bound `sql`** — every terminal call boils down to `pool.acquire()` → `connection.execute()` → `pool.release()`, with the release tied to the stream ending (drain, error, cancel, or break).
- **`ReservedConn`** — `sql.acquire()` already holds one connection for the disposable's lifetime. Queries against it must use *that* connection; per-query acquire/release would re-pool through the connection the user explicitly pinned.
- **`Transaction`** — the scope itself owns the connection from `BEGIN` through `COMMIT`/`ROLLBACK`. Every query inside the scope uses the same connection; release happens when the transaction terminates, not at each query's end.

[ADR-0008](0008-query-lifecycle-and-disposal.md) also notes that early termination (`break`, `.cancel()`, `AbortSignal`, `.dispose()`) must end with the connection back in the pool — none of the cancel paths can leak. That is a connection-acquisition concern, not a `Query<T>` concern.

A clean abstraction is needed before the kernel runtime lands. It must (a) keep `Query<T>` uniform across scopes, (b) put release-on-stream-end in one well-defined place, (c) compose cleanly with the consumer-supplied `AbortSignal` plus `Query<T>`'s own cancel control, and (d) be testable without spinning up a real `Pool`.

## Decision

Introduce **`RequestRunner`** — a single-method port that maps an `ExecuteRequest` to an `AsyncIterable<ResultEvent>`, with connection acquire and release internalised:

```ts
interface RequestRunner {
  run(req: ExecuteRequest, signal?: AbortSignal): AsyncIterable<ResultEvent>
}
```

`Query<T>` holds a `RequestRunner` reference (provided at construction by whatever scope built the Query) and consumes its `AsyncIterable<ResultEvent>` through whatever terminal fired. Every scope wires up the runner appropriate to its semantics. The runner is internal — users never construct one directly; they get a `Query<T>` from `` sql`...` `` (or `conn.tag`...``, or `tx.tag`...``) and the scope has already attached the right runner under the hood.

### Per-scope runner shapes

| Scope | Runner constructs | Acquire | Release |
|---|---|---|---|
| Pool-bound | wraps `Pool` | per-call (`pool.acquire(signal)`) | per-call, on stream-end (drain / error / `iter.return()`) |
| `ReservedConn` | one FIFO queue over the held `Connection` | no-op (already held) | no-op (lifetime owned by the scope) |
| `Transaction` | the same kind of queue over its `Connection`; on a `ReservedConn`, the reserved connection's own queue | no-op | no-op (release on `commit()`/`rollback()`) |

A savepoint is not a scope and has no runner. It is a mark in the transaction ([ADR-0006](0006-queryable-api.md)), and queries run on the transaction.

Pool-bound implementation pattern (shape only):

```ts
function poolRunner(pool: Pool): RequestRunner {
  return {
    run(req, signal) {
      return (async function* () {
        const pooled = await pool.acquire(signal)
        try {
          for await (const event of pooled.connection.execute(req, signal)) {
            yield event
          }
        } finally {
          await pooled.release()
        }
      })()
    },
  }
}
```

The async generator's `try/finally` is the *single place* connection release lives for the pool-bound path. Whether the consumer drains naturally, throws mid-stream, breaks early from a `for await` loop, or aborts via signal, `finally` runs and the connection goes back to the pool.

The runner is the seam where "I own a connection" vs "I need to acquire one" lives — and `Query<T>` doesn't have to know which side it is on.

### Scopes that hold a connection share one queue

A SQL Server connection serves one request at a time. A scope that holds a connection therefore puts every operation into one first-in, first-out queue: tag queries through its runner, and control operations (`BEGIN`, `COMMIT`, `ROLLBACK`, `SAVE`, `ROLLBACK TO`) through an exclusive slot in the same queue. A transaction that is opened on a `ReservedConn` uses the queue of that `ReservedConn`, so nothing on the connection can overlap.

- **A failed operation does not block the queue.** The next operation starts when the previous one settles, whether it succeeded or failed.
- **The wait can be aborted.** A query that is cancelled while it waits rejects at once. It does not wait for the query ahead of it, because the caller may be the one who is reading that query's rows. The operations behind it still wait for the operation that is on the wire.
- **The scope is checked twice.** A guard runs when the tag is called, and again when the operation's turn comes. A transaction adds its own guard to the queue that it shares. Work that was queued before the scope ended is refused with `StateError`, and never reaches a connection that the pool may already have given to another caller.

### Cancellation and signal composition

`Query<T>` owns a private `AbortController` for `.cancel()` and `.dispose()` (the latter calls the former). The signal threaded into `runner.run(req, signal)` is composed from the consumer's signal and `Query<T>`'s own controller signal:

```ts
const composite = signal !== undefined
  ? AbortSignal.any([signal, this.#ownController.signal])
  : this.#ownController.signal
```

The consumer's signal is itself composed when there is more than one: a signal on the scope and a signal on the query both apply, and either one aborts the query ([ADR-0013](0013-cancellation-and-timeouts.md)). `defaultTimeout` applies only when there is neither.

Either side firing aborts the request: an external timeout via `signal`, or an internal `.cancel()`/`.dispose()` via the controller. `AbortSignal.any` (Node 20.3+, below our minimum target per [ADR-0003](0003-runtime-targets.md)) is the load-bearing primitive — it lets us compose without managing a listener manually.

The runner forwards `signal` to `pool.acquire(signal)` and to `connection.execute(req, signal)`. The pool port already specifies signal-driven cancellation ([ADR-0011](0011-pool-port.md)) and the driver port does likewise ([ADR-0010](0010-driver-port.md)). The runner is a passthrough — it does not invent its own cancellation, nor does it own timeouts. It just holds the connection-lifecycle guarantee.

### Cancel ends the runner, then the connection is released

An abort does two things: the driver sees the signal, and `Query<T>` calls `return()` on the runner's iterator. The second is necessary because the consumer may not be reading. A runner that is parked at a `yield` does not see an abort until something resumes it, so without `return()` the connection would stay out of the pool until the next read, which may never come.

The order is fixed:

1. The abort fires (`.cancel()`, `.dispose()`, a signal, or an early exit from `for await`).
2. The runner ends. The driver's `execute()` cancels the request and waits until the server has confirmed that the request has ended.
3. The runner's `finally` releases the connection.
4. The query settles. `.cancel()` and `.dispose()` resolve, and a pending read rejects.

Release never comes before the driver's confirmation. A connection that is released earlier would be reset, or given to the next caller, while the server is still sending the cancelled response.

A cancelled query always settles as cancelled, with `AbortError` or `TimeoutError` and a `phase` ([ADR-0017](0017-error-taxonomy.md)), whatever error the driver raised because of the cancel.

### Why not put `pool.acquire` directly on `Query<T>`

A simpler-looking design would have `Query<T>` accept a `Pool` and do the acquire/release internally. We reject that for three reasons:

1. **Scope flexibility.** `ReservedConn` and `Transaction` don't have a pool to acquire from — they have a held connection. Forcing `Query<T>` to talk to a `Pool` either invents a wrapper-pool that always returns the same connection (extra surface for a contrived case) or ships two different Query implementations (unification lost).
2. **Testability.** A `FakeRunner` is ten lines (an async generator yielding canned events). A `FakePool` requires implementing `Pool`, `PooledConnection`, and a `Connection`. The runner abstraction lets unit tests for terminals, lifecycle, multi-rowset semantics, etc. focus on the Query without spinning up the pool stack.
3. **Future custom executors.** Diagnostics-channel-only tracing modes, retry wrappers, request-rewriting middleware — anything that wants to interpose between `Query<T>` and the wire — fits as a `RequestRunner` layer. Putting `pool.acquire` directly on `Query<T>` would require those to all come up through the `Pool` port, expanding *its* surface for concerns that aren't pooling.

`RequestRunner` is one internal seam; layering on top of it stays additive.

### Construction site

The Client owns the per-scope wiring. `createClient` constructs the pool-bound runner once (wrapping the user's `pool` factory's output) and the `sql` tag returned to the user is bound to that runner. `sql.acquire()` constructs a `ReservedConn`-bound runner over its acquired `PooledConnection`; `sql.transaction()` constructs a transaction-bound runner over its pinned connection. Each builder returns a `Query<T>`-callable scope that has the right runner attached — users never see the runner type, only the queryable they are calling.

The runner construction site for any given scope happens *once* (per scope instance), not per query — the scope holds the runner, and every `` sql`...` `` call against that scope hands the runner reference into the `Query<T>` it constructs. Cheap.

## Consequences

- `Query<T>` is uniform across scopes. The same class, the same terminals, the same lifecycle — only the runner reference differs. A `function takeAQuery(q: Query<T>)` works identically with a pool-bound, reserved-conn-bound, or transaction-bound query.
- Connection release for the pool-bound path lives in *one* place: the `poolRunner`'s async-generator `finally` block. Every cancel path (drain, error, `iter.return()`, signal abort) runs through it. There is no second release path that could diverge from the first.
- Tests for `Query<T>` use a hand-rolled `FakeRunner` that yields canned `ResultEvent[]`. No `Pool` / `Connection` test fixtures needed for terminal / lifecycle / shape-mapping tests.
- The runner abstraction is internal. There is no public `RequestRunner` factory the user constructs — they get queryables (the pool-bound `sql`, `await using conn = sql.acquire()`, etc.), and scopes wire runners under the hood.
- A future feature that wants to interpose on the wire (a retry wrapper, an outbound-SQL rewriter, a per-request tracing layer) lands as a `RequestRunner` decorator without changing `Query<T>`.

## Details that the implementation settled

- **Name.** `RequestRunner` stays: it runs a request.
- **`ping()` is not on the runner.** The runner runs requests. `ping()` belongs to the `Connection` port, and hooks reach it through the `Queryable` that they receive ([ADR-0011](0011-pool-port.md)).
- **Construction.** `new Query({ runner, request, signal })` takes an options object, so new fields do not change existing callers.
- **Scope signals.** A scope's signal and a query's signal are composed, as described above.
- **`.rowsets()` and `iter.return()`.** The runner sees only the end of the whole request. When the consumer leaves an inner rowset early, `Query<T>` reads and discards the rest of that rowset. When the consumer leaves the outer iteration, the request is cancelled.

## Spike findings (V-1)

Validated by a vertical-slice cut implementing the runner + a minimal `Query<T>` (`.then()` + `.all()` only) tested against a hand-rolled `FakeRunner` that simulates the pool-bound async-generator `try/finally` pattern:

- The async-generator `try/finally` releases the connection on **every** consumed-stream exit path tested — natural drain (the `done` event from the runner), runner-side errors (the runner throws mid-stream), and Query-internal throws that interrupt the for-await loop (`MultipleRowsetsError` fires when a second `metadata` token arrives, and the for-await's auto-`iter.return()` propagates into the runner's `finally`). The pattern is sound.
- `Query<T>` constructed with `{ runner, request, signal }` reads cleanly. Lazy execution is straightforward — the runner is only invoked when a terminal fires, never at construction.
- A `FakeRunner` is a 15-line async generator yielding canned `ResultEvent[]` — zero `Pool` / `Connection` fixture surface needed to test `Query<T>` shape mapping, single-consumption, multi-rowset detection, and release-on-end.

## Alternatives considered

**`Query<T>` accepts a `Pool` directly.** Rejected — see "Why not put `pool.acquire` directly on `Query<T>`" above. The summary: scope flexibility, testability, and future executor middleware all argue for the seam.

**`QueryBuilder` produces a plan; `Executor.run(plan)` returns the executing `Query<T>`.** Considered — it is the textbook decoupling. Rejected because it adds a second user-facing object (the plan) that buys nothing in the public API: the user already writes `` sql`...` `` and gets back something they can `await`, `for await`, `.raw()`, etc. Splitting that into "plan + execute" doubles the cognitive load for a separation users do not need to see. The internal `RequestRunner` already gives us the decoupling where it actually matters (testing, scope variation, middleware) without burdening the surface.

**Push the `Connection` into `Query<T>` at construction (no runner — just hold the connection).** Considered for `ReservedConn` / `Transaction` scopes where the connection is already held. Rejected because the pool-bound case still needs lazy acquire-on-terminal — the user can build a `Query<T>` and never fire a terminal, in which case no connection should be touched. A `Connection` reference at construction time forces eager acquire, breaking the laziness contract from [ADR-0008](0008-query-lifecycle-and-disposal.md). The runner is the layer that bridges "lazy in pool-bound mode" with "already-held in scoped mode."

**Make `Query<T>` itself an `AsyncIterable<ResultEvent>` and let consumer code do the row-shaping.** Considered as a more functional design. Rejected because row shaping (object form, raw form, last-wins on duplicate names), trailer accumulation (`info`, `print`, `envChange`, `rowsAffected`, `output`, `returnValue`), and `MultipleRowsetsError` detection are all `Query<T>` concerns the kernel must own — they are part of [ADR-0006](0006-queryable-api.md) / [ADR-0007](0007-query-result-presentation.md)'s public contract. Pushing them onto consumer code is a bigger break than this ADR is empowered to make.

## References

- [ADR-0006: Unified queryable API](0006-queryable-api.md) — `Query<T>` shape and terminals.
- [ADR-0007: Query result presentation](0007-query-result-presentation.md) — row shaping, trailer data, `MultipleRowsetsError`.
- [ADR-0008: Query lifecycle and disposal](0008-query-lifecycle-and-disposal.md) — laziness, cancel paths, `await using` contract.
- [ADR-0010: Driver port](0010-driver-port.md) — `Connection.execute(req, signal): AsyncIterable<ResultEvent>`.
- [ADR-0011: Pool port](0011-pool-port.md) — `pool.acquire(signal)`, signal-driven cancellation, hook lifecycle.
- [ADR-0013: Cancellation and timeouts](0013-cancellation-and-timeouts.md) — `AbortSignal` as the single cancellation primitive.
