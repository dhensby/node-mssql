# ADR-0006: Unified queryable API with cardinality terminals

- **Status:** Accepted
- **Date:** 2026-04-22
- **Deciders:** @dhensby

## Context

The v12 library exposes four separately-shaped entry points for running SQL: `ConnectionPool`, `Request`, `Transaction`, and `PreparedStatement`. Each behaves differently:

- `Promise.all` works on requests against the pool but not on requests against a `Transaction` or a `PreparedStatement` — users get an `EREQINPROG` runtime error with no compile-time hint.
- Result shapes differ between them — a plain query returns one thing, a stored proc returns another, and the OUTPUT clause of an INSERT lands in yet another field.
- Lifecycle responsibilities are spread across the four types and the user has to remember which to acquire, release, commit, or dispose.

Modern libraries have converged on a better shape:

- `postgres.js` treats a tagged template function as the *entire* queryable — pool, reserved connection, transaction, and savepoint all expose the same callable.
- `better-sqlite3` uses cardinality-named terminal methods (`.get`, `.all`, `.run`, `.iterate`) instead of a single `.query()` whose return shape depends on the SQL text.
- `jose` applies builder patterns for multi-step producers and plain function calls for one-shots.

## Decision

This ADR records the **top-level decision**: one queryable shape, the dual-protocol `Query`, the terminal set, and the scope-factory rules. Result presentation (`.raw()`, `.columns()`, trailer data, side channels), query lifecycle and disposal semantics, and re-executable templates (stored procedures, prepared statements) are large enough to merit their own discussion and are out of scope here.

### One shape across every scope

The `sql` value returned from `createClient` is a tagged-template callable. Pool, reserved connection, and transaction are all the same shape — the callable, bound to a scope. `Promise.all` always works; whichever scope is serialised internally (a reserved connection, a transaction) queues parallel callers on the underlying connection so the user never sees a serialisation error.

The tag returns a `Query<T>` object that is **simultaneously** a `PromiseLike<T[]>` and an `AsyncIterable<T>`. Both `await` and `for await` work directly on the tag, and cardinality-named terminals provide explicit alternatives for each consumption mode and for cases the two base protocols do not cover:

```ts
// Awaited — buffered
const rows: User[] = await sql`select * from users`

// Iterated — streamed
for await (const user of sql`select * from users`) { ... }
```

| Terminal | `await` returns | `for await` yields | Notes |
|---|---|---|---|
| *(none)* | `T[]` | `T` | Default = `.all()` / `.iterate()` — single rowset assumed |
| `.all<T>()` | `T[]` | — | Explicit alias for the default `await` behaviour |
| `.iterate<T>()` | — | `T` | Explicit alias for the default `for await` behaviour |
| `.run()` | `QueryMeta<O>` | — | Drains the response *without buffering rows* — memory-efficient for DML or procs whose rowsets you do not need |
| `.result<T>()` | `{ rows: T[]; meta: QueryMeta<O> }` | — | Buffers rows *and* returns trailer in one shape. Inline-friendly for DML with `OUTPUT` and procs whose `output` parameters are wanted alongside rows; equivalent to `await q.all()` + `q.meta()` but in one terminal call |
| `.raw<R>()` | `R[]` | `R` | Toggle view: rows arrive as `unknown[]` tuples instead of objects. Preserves duplicate columns, matches `.columns()` order; otherwise identical to the Query it was called on |
| `.columns()` | `ColumnMeta[]` | — | Column metadata for the first rowset. Resolves at the first metadata token |
| `.rowsets<Tuple>()` | `Tuple` | `AsyncIterable<Tuple[number]>` | Multi-rowset: buffered tuple when awaited, nested stream when iterated. Each inner rowset carries its own `.columns()` |

### Single-rowset terminals throw on multi-rowset

**Single-rowset *consuming* terminals throw on multi-rowset.** If a query using `.all`, `.iterate`, `.raw`, or the default `await` / `for await` encounters a second rowset boundary, it rejects with `MultipleRowsetsError` pointing at `.rowsets()`. Silent concatenation would lose structure; silent first-rowset-only would lose data; failing loud forces the user to be explicit when a query they expected to be single-rowset isn't.

Only column metadata starts a rowset. A statement that returns no columns (`INSERT`, `UPDATE`, `DECLARE`, `PRINT`) adds a row count to the trailer and is not a rowset, so a batch that has several of these and one `SELECT` is a single-rowset query.

`MultipleRowsetsError` fires only for terminals that are **actively presenting rows to the caller** across a rowset boundary. Drain-only paths — `.run()` — are deliberately oblivious to rowset boundaries: they are draining the response to clear the request, not promising any shape to the caller, so a second rowset boundary is indistinguishable from a normal row boundary to them. `MultipleRowsetsError` is the concern of *row-shape-promising* terminals only.

`MultipleRowsetsError` is a non-recoverable terminal failure: the promise rejects (or the iterator throws) and the query is done. There is no "catch and continue" path — by the time the error fires, we have already passed at least one rowset boundary, so the single-rowset contract the terminal promised is broken. Users who want to continue processing past the boundary switch terminal to `.rowsets()`. For the async-iterable terminals (default `for await`, `.iterate()`, `.raw()`), catching inside the `for await` loop does not trigger the iterator's `return()` — but by the time control re-enters the loop the generator has thrown, so the iterator is already done; there is no resume. This is an intentional design choice over a recoverable variant: the recovery path would require buffering state across rowset boundaries the single-rowset terminal explicitly does not want to carry.

### Single-consumption for row-consuming terminals

Each `Query<T>` object is single-consumption for row-consuming terminals: once `.all()`, `.iterate()`, `.raw()`, or the default `await` / `for await` has drained the stream (or errored), a second consuming terminal on the same object throws — `await q.all()` followed by `await q.iterate()` throws on the second call. To run the same SQL again, call the tag again — each call produces a new `Query<T>` and a new server round-trip. To run it once and share the materialised rows, `await` it and share the resulting `T[]`. `.columns()` may be awaited repeatedly and resolves concurrently with a consuming terminal — both observe the same underlying stream without competing for it. `.meta()` is a synchronous getter on the terminated-stream state, callable any number of times once the consuming terminal has completed.

Stored procedures and prepared statements are the deliberate exception to single-consumption: they are *templates*, and each `.bind().terminal()` call produces a fresh internal Query for a fresh round-trip.

### Multi-rowset, buffered or streamed

SQL Server treats multi-statement requests and multi-`SELECT` stored procedures as first-class — multiple result sets land on one request. Rather than splitting this across two terminals, the `.rowsets()` terminal is both thenable and async-iterable (same pattern as `Query` itself at the top level), and the user picks consumption mode by how they consume it:

```ts
// Buffered: await yields a typed tuple
const [users, orders] = await sql`
  select * from users;
  select * from orders
`.rowsets<[User, Order]>()

// Streamed: for await yields one AsyncIterable per rowset, in order
for await (const rowset of sql`
  select * from users;
  select * from orders
`.rowsets<[User, Order]>()) {
  for await (const row of rowset) {
    // row is User on the first outer iteration, Order on the second
    process(row)
  }
  // rowset fully drained — do per-rowset boundary work here
}
```

The streamed shape is `AsyncIterable<AsyncIterable<Tuple[number]>>`. **TypeScript cannot per-iteration-narrow against the tuple positions** — each yielded rowset is typed as the union of the tuple's elements (`AsyncIterable<User | Order>`), not as the position-specific type. Runtime emits rowsets in source-SQL order, and row order within a rowset is as the server emits it, but the type system doesn't reflect the position. Users who need per-rowset typing either:

- Use the **awaited form** `const [users, orders] = await q.rowsets<[User, Order]>()` — this narrows correctly as a tuple because the whole structure exists before TS sees it. Best when materialisation is acceptable.
- Discriminate inside the `for await` loop by rowset index (`let i = 0; for await (...) { if (i === 0) { /* cast */ } i++ }`) — workable but ugly.

A future `q.rowsetsTagged<[User, Order]>()` returning `{ index: 0; rows: AsyncIterable<User> } | { index: 1; rows: AsyncIterable<Order> }` could cover the streamed-and-typed case via discriminated-union narrowing. Out of scope for v13.0; non-breaking to add if real demand emerges.

**Break semantics:**

- **Breaking out of the inner loop** advances past the current rowset boundary. The library drains and discards the remaining rows of the current rowset, then yields the next rowset to the outer loop. The user's gesture is "done with this rowset," and the runtime treats it that way — the request itself continues. If there are no more rowsets, the outer loop terminates normally on its next pull.
- **Breaking out of the outer loop** cancels the underlying request. The driver's cancel path fires, the connection is returned to the pool, and nothing further is read from the wire.

The asymmetry is intentional and matches what `break` means in any nested-iteration context: inner break ends iteration of *that* collection, outer break ends iteration of the whole thing. The cost of the inner-break drain is reading and discarding bytes the user did not want; the benefit is that the rowset *following* the broken one is delivered intact, rather than forcing the user to choose between "consume the whole prior rowset just to see the next" and "cancel everything."

This shape has no direct prior art in the SQL-client landscape — Go's `database/sql` uses a pull cursor (`rows.NextResultSet()`), Oracle's node-oracledb uses implicit-result arrays of per-rowset streams, and mssql v12 uses flat `'recordset'`/`'row'` events. Nested async iterables compose better with TypeScript tuple typing and with `for await`, and they avoid the "which rowset is this row from?" state machine that flat events force on consumers.

### Scope factories — extend, don't replace

All scopes return the same callable shape, and every scope factory shares one signature pattern: each returns a builder that is awaitable (resolving to an `AsyncDisposable` handle) and carries chainable configuration methods. The handle, once awaited, *is* the callable tag plus the scope's lifecycle methods:

```ts
sql                                          // pool-bound queryable
await using conn = await sql.acquire()       // ReservedConn — dispose releases to pool
await using tx   = await sql.transaction()   // Transaction  — dispose rolls back if not committed

// Configuration via chained builder methods (no options bag):
await using conn = await sql.acquire().signal(req.signal)
await using tx   = await sql.transaction().isolationLevel('serializable').signal(req.signal)
```

Each layer **extends** the callable rather than replacing it. `ReservedConn` and `Transaction` are both callable tags (so the queryable API works directly on them) plus the lifecycle methods specific to that scope:

| Scope | Adds beyond the callable | Disposal default |
|---|---|---|
| `ReservedConn` | `.transaction()` | release to pool |
| `Transaction` | `.commit()`, `.rollback()`, `.savepoint()`, `.rollbackSavepoint()`, `.releaseSavepoint()` | rollback if not committed |

`.transaction()` opens a transaction on the pool-bound `sql` or a `ReservedConn`. Within a transaction, partial rollback is done with **savepoints** — `tx.savepoint()` / `tx.rollbackSavepoint()` — not with nested transaction objects (see "Savepoints" below). A unified, re-entrant model where `.transaction()` *also* nests on a `Transaction` — making pool / reserved connection / transaction / savepoint a single interchangeable scope type — is attractive for dependency-injection (e.g. handing a test its transaction as "the client"), but it is **deferred**; see "Alternatives considered".

Configuration is by chained builder methods, not an options-bag — `.signal(s)` on every scope factory, plus `.isolationLevel(level)` on `sql.transaction()`. The shape mirrors `Query<T>`: each factory returns a builder that is awaitable (triggering the scope creation on `await`, resolving to the scope handle) and carries the chainable configuration. There is no `opts` argument; the chain is the configuration surface.

There is no callback form (e.g. `sql.transaction(async tx => { ... })`) — `await using` is the single mental model.

The same stance applies to procedures and prepared statements — they extend `Query<T>` rather than introducing a parallel hierarchy. Users learn one shape and see it extended at each layer, not replaced.

### Transaction isolation level

`sql.transaction()` runs at `'read committed'` — the library's asserted default — unless overridden at one of two points:

- **Client-level default.** `createClient({ defaultIsolationLevel: 'serializable' })` sets the level applied to every transaction created from this client.
- **Per-call.** `.isolationLevel('snapshot')` on the transaction builder overrides the client default for that one transaction.

Effective level resolution: per-call > client default > `'read committed'` (library default). The kernel always passes a concrete effective level through the driver port — there is no "no override" case at the port boundary; either the user supplied a level or the library default fills it in.

```ts
createClient({
  driver: tedious(),
  defaultIsolationLevel: 'serializable',
})

await using tx = await sql.transaction()                            // SERIALIZABLE
await using tx = await sql.transaction().isolationLevel('snapshot') // SNAPSHOT (per-call wins)
```

Supported levels: `'read uncommitted'`, `'read committed'`, `'repeatable read'`, `'snapshot'`, `'serializable'` — strict lowercase. Other casings (e.g. .NET-style `'ReadCommitted'`) throw `TypeError` at the call site: the TypeScript literal type rejects them at compile time, and a runtime validator covers JavaScript callers and dynamically-built strings. SNAPSHOT requires `ALLOW_SNAPSHOT_ISOLATION ON` at the database level; the library does not validate this — SQL Server raises an error if it is off.

**The driver implements.** The kernel passes the effective level (always concrete, never undefined) through the driver port; the driver picks the native mechanism (ODBC connection attribute, `SET TRANSACTION ISOLATION LEVEL` batch, etc.) and is obligated to honour the input. Asserting the library default explicitly — rather than inheriting whatever the server-session happens to be at — makes wire-level behaviour deterministic across deployments: every transaction in a trace has an unambiguous level, independent of pool reuse, prior session state, or operator-configured server-side defaults.

**Savepoints inherit.** Savepoints share the transaction's isolation level — the protocol has no per-savepoint override. So `.isolationLevel()` lives on `sql.transaction()` only; there is nothing to set on `tx.savepoint()` (see "Savepoints" below).

### A transaction that the server has ended

SQL Server can end a transaction without a `ROLLBACK` from the client: with `XACT_ABORT ON`, on a deadlock, or when the batch itself runs `ROLLBACK`. The server then continues in autocommit mode. Without a check, the next statement in the `await using` block would run and be committed on its own, outside the transaction that the caller believes in.

The kernel therefore reads `Connection.inTransaction` ([ADR-0010](0010-driver-port.md)) after each operation. When the transaction has gone:

- `tx.state` becomes `'aborted'`.
- Every later query, savepoint and `commit()` rejects with `TransactionError` and sends nothing. Its `cause` is the server error that ended the transaction, when there was one.
- `rollback()` and disposal succeed and send nothing, because there is nothing left to roll back.

**A failed `BEGIN`, `COMMIT` or `ROLLBACK` can leave the transaction open.** When the connection still has an open transaction after one of these fails, the kernel closes the connection and does not return it to the pool. The next borrower can never inherit the transaction. If the transaction was opened on a `ReservedConn`, that scope ends too.

**Disposal never rejects.** An error from the implicit `ROLLBACK` would replace the error that made the block exit. A caller who needs the outcome calls `rollback()`.

**One transaction at a time on a connection.** `conn.transaction()` on a `ReservedConn` that already has an open transaction throws `StateError`. SQL Server would accept the second `BEGIN` and only count it, and the first `ROLLBACK` would then discard both.

### Savepoints — transaction-managed bookmarks

Within a transaction, partial rollback is done with **savepoints**: named bookmarks the transaction records on a LIFO stack. A savepoint is *not* a transaction — it has no independent commit. There are two wire operations — creating a mark (`SAVE TRANSACTION <name>`) and rolling back to one (`ROLLBACK TRANSACTION <name>`) — plus one **application-layer** operation, **release**: dropping a mark from the stack while keeping its work, so a later rollback goes further back. SQL Server has no `RELEASE SAVEPOINT` verb (unlike Postgres / SQLite), so release is purely stack bookkeeping — no round-trip. The **transaction owns the stack**, so it can orchestrate rollbacks and releases even when the caller doesn't hold a savepoint handle.

```ts
await using tx = await conn.transaction()
await tx`INSERT …`.run()

const sp = await tx.savepoint()         // SAVE TRANSACTION — push a mark
await tx`INSERT …`.run()
await sp.release()                       // done with sp: keep its work, drop the mark (no wire op)

const sp2 = await tx.savepoint()
await tx`INSERT …`.run()
await sp2.rollback()                     // ROLLBACK TRANSACTION sp2 — undo the work after sp2
// …or, when the handle isn't in scope (e.g. across test-fixture hooks):
await tx.rollbackSavepoint()             // roll back to the most-recent live mark

await tx.commit()                        // the only durable commit; keeps everything not rolled back
```

**Queries run on the transaction.** Savepoints are markers, not scopes — you keep issuing `` tx`…` `` and use savepoints only to bound what a later rollback undoes. `tx.savepoint()` returns a small handle — `{ name, rollback(), release(), [Symbol.asyncDispose] }` — for callers who want to target a specific mark; `tx.rollbackSavepoint(name?)` and `tx.releaseSavepoint(name?)` are the transaction-orchestrated paths (the latest mark, or a named one). The handle-less paths are what make savepoints usable where the creating scope isn't in reach — e.g. test fixtures that bracket each `describe` / `beforeEach` with `tx.savepoint()` and `tx.rollbackSavepoint()` / `tx.releaseSavepoint()` without threading handles through.

**Release vs rollback.** Both pop the mark (and any marks created after it) off the stack; they differ only in what happens to the work since the mark. `release()` **keeps** it ("I'll never come back to this point — let the next rollback go further back"); `rollback()` **discards** it (`ROLLBACK TRANSACTION`). Release is the explicit "I'm done with this bookmark" — it returns the stack to where it was so a later `tx.rollbackSavepoint()` can't accidentally land on a mark you're finished with.

**Kept by default.** A savepoint's work is part of the transaction; it commits when the transaction commits unless you explicitly **roll back** to (or past) the mark. Release and disposal both *keep* the work — `await using sp`'s disposal releases the mark (drops it from the stack) if you haven't already rolled it back or released it. This is the right default *because* a savepoint is a bookmark, not a transaction: a `Transaction` rolls back on dispose if you don't commit it (you must commit a transaction to keep its work), whereas a savepoint has nothing to commit — disposing it drops the bookmark and leaves its work in the transaction. SQL Server's lack of a `RELEASE` verb stops being a wart and becomes the model.

**Rolling back to a mark pops the stack to it.** `ROLLBACK TRANSACTION X` discards everything done after savepoint X — *including any savepoints created after X*. So rolling back to X (via `sp.rollback()` or `tx.rollbackSavepoint(...)`) removes X and every later mark from the stack; their handles are spent. Rolling back to an *earlier* mark therefore invalidates the later ones — which is correct, and is exactly the consistency the transaction-owned stack buys: a later savepoint's handle is never left believing it is live after an earlier rollback discarded its mark on the server. A spent savepoint handle's `.rollback()` throws `TypeError`; its `await using` disposal is a forgiving no-op.

**The transaction clears the stack on settle.** `tx.commit()` commits the whole transaction (every un-rolled-back mark's work included); `tx.rollback()` discards all of it. Both clear the savepoint stack, leaving any outstanding handle spent (explicit `.rollback()` throws, disposal no-ops). Crucially, settling the transaction is **one wire operation** regardless of how many savepoints are open: there is no per-savepoint settlement ceremony, and `tx.rollback()` in particular does **not** issue a cascade of `ROLLBACK TRANSACTION <mark>` round-trips first — a single `ROLLBACK` discards everything. (This is why savepoints are managed by the transaction rather than modelled as nested transactions you must individually settle — that ceremony would be wasted wire traffic for an unrecoverable transaction, and a lost child handle could otherwise block the parent's commit with no way to settle it.)

**Settling is idempotent, and control ops serialise with queries.** The first call to settle is recorded synchronously and held; every later `commit()`, `rollback()`, or disposal awaits that same outcome rather than issuing a second wire op. So parallel `commit()`s collapse to one `COMMIT`, and an un-awaited `commit()` followed by `await using` disposal is *not* turned into a rollback — disposal sees the in-flight settle and waits for it ("rollback if not committed" means *and not committing*). The wire control ops themselves — `BEGIN` / `SAVE` / `ROLLBACK TO` / `COMMIT` / `ROLLBACK` — run through the same single-in-flight queue as the transaction's queries (TDS serves one request per connection), so a control op never overlaps a query or another control op: two `tx.savepoint()` calls raced with `Promise.all` create two ordered marks instead of colliding (no `EREQINPROG`), and a `commit()` issued while a query is still running waits for it. This is the transaction-scope side of the "scopes serialise internally; `Promise.all` always works" guarantee above — it covers control ops, not only queries.

**Names** are library-generated via the shared object-id scheme (`savepointName()`, [ADR-0016](0016-object-id-format.md)) — `sp_<process-tag>_<counter>`, a valid ≤32-character SQL Server savepoint identifier. Because the name travels to SQL Server as a savepoint identifier it is SQL-safe by construction and is *not* subject to a custom `idGenerator` override (see ADR-0016, "Wire identifiers are excepted"). `sp.name` exposes it for `tx.rollbackSavepoint(name)` and for diagnostics correlation.

### Raw SQL escape hatch (`sql.unsafe`)

The tagged-template form is the only safe-by-construction way to write SQL in this library — `` sql`...` `` parameterises every interpolation at the type level, so a `${userInput}` literally cannot inject. A small number of real cases nonetheless need to run a SQL string the library did not author:

- **Query-builder output.** Tools like Kysely or Drizzle's compiled output produce a `{ text, params }` pair. The library cannot statically verify what they generated, but it can run the result.
- **External tooling that emits SQL** — migration generators, schema-diff tools, query catalogs — where the string is authored outside the library and arrives fully formed.

```ts
sql.unsafe(text: string, params?: Record<string, unknown> | unknown[]): Query<T>
```

`sql.unsafe()`:

- Returns the same `Query<T>` shape, so terminals (`.all()`, `.iterate()`, `for await`, etc.) work identically.
- Parameterises `params` exactly like the tagged-template path — values bind on the wire; only the text is raw.
- Checks each parameter name before anything is sent, because a name goes into the declaration text and is not a bound value. A name is a string of 1 to 127 characters, of the characters that SQL Server allows in an identifier. Any other name throws `TypeError`.
- Is available on every scope (the pool-bound `sql`, a `ReservedConn`, a `Transaction`) — it is a method on the same callable, not a top-level one.

The name is the warning. `sql.unsafe(...)` stands out in source review and `grep -r "sql\.unsafe"` finds every escape-hatch use in a codebase in one pass — a property the design relies on, and which is what motivates `unsafe` being a separate method rather than an option on the base callable.

Native sql-fragment composition — composing safe `` sql`...` `` fragments into larger queries without round-tripping through a raw string — is **out of scope for this library, by design**. Dynamic SQL belongs in dedicated query-builder libraries (Kysely, Drizzle, Slonik, et al.), which solve fragment composition properly with mature type-level safety, parameter merging, and ecosystem-specific helpers. This library's value proposition is *safe execution* of SQL, not *construction* of it; conflating the two would duplicate work the query-builder ecosystem already does well, expand the API surface significantly, and pull this library in a direction it deliberately is not.

`sql.unsafe(text, params)` is the **permanent integration point** for query-builder output. A user who needs dynamic SQL picks a builder, lets it produce a `{ text, params }` pair, and feeds that through `sql.unsafe`. Future effort goes toward making that integration safer and more ergonomic — type-level annotations on builder results, branded fragment types we accept from known builders, dedicated channels for builder telemetry — not toward building native fragment composition here.

### Session-scoped state (temp tables, settings)

SQL Server binds certain objects to the session, not the request: `#temp_table` persists across requests on the same connection, `SET LANGUAGE` persists, `DECLARE @var` does not (it is statement-scoped). Under pooling, "the same connection" only holds while a holder owns that connection — once released, another acquirer may pick it up.

Users who rely on session-scoped state (create temp table → query it → drop it) need to pin a connection for the lifetime of the session:

```ts
await using conn = await sql.acquire()
await conn`create table #items (id int)`.run()
await conn`insert into #items (id) select id from source where ...`.run()
const rows = await conn`select * from #items`
// #items is discarded when the connection resets on release
```

`sql.transaction()` pins one connection for the scope duration — so temp tables are a natural fit inside a transaction (and inside its savepoints, which share that connection).

What breaks (deliberately, to match pool semantics): using a raw `sql` tag (pool-bound) for the *first* statement and then another raw `sql` tag for the *second* is not guaranteed to land on the same connection. The temp table from statement one may not exist for statement two. There is no library-level magic to make this work; the user pins the connection with `acquire` / `transaction`, or they accept that each tag call can land anywhere. This is the same trade-off every pooled DB client makes; the escape hatch (`sql.acquire()`) is small and explicit.

The connection's default reset-on-release (`Connection.reset()`, called by the pool adapter inside its release path) restores the connection to its initial-acquired state — temp tables cleared, `SET` settings reset, isolation level reset, and **database context restored**. A pool-bound `` sql`USE other_db`.run() `` on one acquirer does not leak into the next acquirer's view: the driver tracks current database via TDS `ENVCHANGE` and reverts on reset when it differs from the initial.

## Consequences

- Learning the API is learning one callable, a handful of terminals, and `.meta()` for trailer data. Every scope works the same way.
- `Promise.all` always works. `EREQINPROG` is never surfaced; scopes that own a single underlying connection queue callers internally.
- Consumers no longer carry context about "what kind of thing is this" — a function taking `sql: Queryable` can be called with the pool, a reserved connection, or a transaction (top-level or nested) with identical behaviour.
- Result shapes are chosen at the call site by the terminal, not inferred from the SQL text. The long-standing "is my result in `.recordset` or `.output`?" confusion (issue #1562) goes away.
- The tagged-template form makes it impossible to forget parameterisation at the type level. `` sql`select * from t where id = ${id}` `` always binds `id` as a parameter, never interpolates.
- Raw string SQL is supported only through `sql.unsafe(text, params)`, an explicit escape hatch scoped to SQL authored outside the library (query-builder output, external tooling). The name signals intent and `sql.unsafe` calls in a v13 codebase should be exceptional, not a standard pattern.
- Each scope factory (`sql.acquire()`, `sql.transaction()`, and the procedure / prepared-statement templates) returns an `AsyncDisposable` handle that adds its scope-specific methods on top of the same callable tag shape. Consumption is uniform: `await using` for cleanup, explicit `.commit()` / `.rollback()` (or `.release()` for a reserved connection) on the happy path; within a transaction, `tx.savepoint()` / `tx.rollbackSavepoint()` bound partial rollbacks. There is no callback wrapper form — `await using` covers the automatic-cleanup case the wrapper would have given, and one shape is easier to learn than two.
- Session-scoped state (temp tables, `SET` settings, database context) works the way it does in every pooled SQL client: safe inside `sql.acquire()` / `sql.transaction()` (and its savepoints), not safe across bare pool-bound `sql` calls. The default `Connection.reset()` on release fully restores the connection to its initial-acquired state — including the database context, which the underlying TDS reset primitive does not cover but the driver does.

## Alternatives considered

**Re-entrant `.transaction()` — a single interchangeable scope type (deferred).** A unified model where `.transaction()` is re-entrant — calling it on a `Transaction` opens a nested transaction of the *same type*, implemented as a savepoint — so that pool, reserved connection, transaction, and savepoint are one interchangeable callable scope. The appeal is real: a function (or a test harness) can take "a scope" and call `.transaction()` on it without knowing whether it holds a pool, a connection, or an enclosing transaction — e.g. injecting a transaction as the application's "client" so a suite's writes roll back transparently. It was prototyped and rejected **for v13.0, deferred as future work**, because it forces the awkward parts of the tree-vs-stack impedance mismatch into the core: nested transactions present a tree, but SQL Server savepoints are a flat stack, so siblings and out-of-creation-order settlement need either an artificial "one open child" constraint or a cascade-tracking stack to stay consistent; and modelling each savepoint as a transaction (with its own commit/rollback/disposal) imposes settlement ceremony on a primitive that has no `RELEASE` and where a lost child handle can block the parent's commit. The transaction-managed savepoint model (above) is the simpler, honest base: savepoints are bookmarks the transaction owns, kept-by-default, settled wholesale when the transaction settles. The re-entrant unification can be layered on top later once the base is proven, without changing the savepoint semantics underneath.

**Keep v12's four separate types, with better types.** Rejected — the parallel-request limitation is a genuine ergonomic failure that strict typing does not solve.

**A monolithic `.query()` returning a fat object.** Rejected — better-sqlite3 proves cardinality-named terminals are clearer and produce better types.

**Thenable OR async-iterable, not both — pick one and put the other on a terminal.** Considered for the clarity it brings: a `Query` object that is *only* awaitable, with iteration on `.iterate()` (or vice versa), makes the consumption mode unambiguous at the type level. Rejected because both `` await sql`...` `` and `` for await (... of sql`...`) `` are the most natural, lowest-ceremony forms a user reaches for, and the underlying transport supports both cheaply from the same `Query` object — we just pick which protocol the terminal drives. Re-consumption is handled by making every `Query<T>` single-consumption for row terminals (second `await` or second `for await` on the same object throws), not by amputating one of the two idioms. Explicit `.all()` / `.iterate()` terminals remain as readable aliases and for the cardinalities the two base protocols do not cover (`.run()`, `.raw()`, `.rowsets()`).

**Ship `.one()` / `.get()` as v13.0 terminals.** Considered — every major client ships at least one of them. Deferred to v13.1+ as non-breaking additions. `.one()` is a thin wrapper around `(await q.all())[0] ?? null`; the inline form is one line and makes the "or what on empty?" question explicit at the call site rather than buried in terminal semantics. Better-sqlite3's `.expand()` for joined-row namespacing is a separate future consideration, also v13.1+. v13.0 commits to the cardinality-named terminal set (`.all()`, `.iterate()`, `.run()`, `.result()`, `.rowsets()`) plus the view-toggle (`.raw()`) and shape-introspection pair (`.columns()`, `.meta()`); everything else is additive.

**Defer `.result()` to v13.1+.** Earlier draft. Reversed: `.result()` ships in v13.0 because the inline-await DML-with-`OUTPUT` case is the most-cited migration friction from v12 (which always returned `{ recordset, rowsAffected, output, returnValue }`). Without `.result()`, that case forces three lines (`` const q = sql`…`; const rows = await q; const { rowsAffected } = q.meta() ``) for what reads naturally as a one-liner. The cost is one additional terminal in the v13.0 surface; the benefit is cleanly serving the migration window where v12-shaped expectations are at their strongest. `.all()` + `q.meta()` remains available for users who prefer it.

**Force a single fixed transaction isolation level (e.g. always `'read committed'`).** Considered for API simplicity. Rejected — workloads legitimately need other levels: SERIALIZABLE for invariant-preservation transactions where phantom reads break correctness, SNAPSHOT for read-mostly workloads against hot OLTP tables, READ UNCOMMITTED for reporting against busy tables where dirty-read tolerance is acceptable. Forcing one level would push these users to `sql.unsafe('SET TRANSACTION ISOLATION LEVEL ...')` plus a transaction, which is uglier and arguably less safe (the SET is session-level, not transaction-bound, so it can leak past the user's intended scope). Per-call `.isolationLevel()` plus a client-level default is the right shape — it covers the "whole codebase wants SERIALIZABLE" case without forcing per-transaction noise, and the per-call override handles the exceptions.

**Folding raw-SQL into the base `sql()` callable as an option (`sql(text, { unsafe: true })`).** Rejected for two reasons. First, the same call shape for safe and unsafe defeats the visual distinction the design relies on — `sql.unsafe(...)` stands out at code review and grep in a way that an option flag does not. Second, the base tag would need a multi-signature overload distinguishing tagged-template invocations from function calls at runtime by inspecting the first argument's shape (`TemplateStringsArray` for the tag form, `string` for the unsafe path). The runtime branch and the type-overload tax pay for an ambiguity we deliberately do not want — there is no scenario where it should be unclear at the call site whether a query was authored as a safe template or as a raw string.

**Callback form for transactions (`sql.transaction(async tx => { ... })`, including nested).** Considered for parity with `postgres.js` / Drizzle / Prisma, where the callback form is the dominant idiom for auto-commit-on-success / auto-rollback-on-throw ergonomics. Rejected because v13's stated direction is no callback surface ([ADR-0001](0001-scope-and-goals.md)) and `await using` already gives us the auto-cleanup that the callback form's main appeal was: disposal-as-rollback runs on early `return`, on `throw`, and on natural scope end. Maintaining both forms would cost a real second code path and a "which do I use here?" question for every user, with no added capability — anything expressible in the callback form is one `await using` block away. Users who prefer the callback ergonomic, scoped to their own conventions, write a three-line wrapper around `await using` themselves:

```ts
async function withTx<T>(fn: (tx: Transaction) => Promise<T>): Promise<T> {
  await using tx = await sql.transaction()
  const out = await fn(tx)
  await tx.commit()
  return out
}
```

**`.clone()` to permit re-consumption, mirroring `fetch`'s `Response.clone()`.** Considered because the pattern is familiar from HTTP. Rejected — the analogy breaks down. `Response.clone()` works by tee-ing the underlying byte stream so two consumers can read the same body without the server being asked twice; the library pays the cost in memory. For SQL, the server has already started sending rows by the time you have a `Query`, but each row is a *decoded* JS object with its own allocations, type coercions, and column-name bindings. A clone that replays rows is a materialisation regardless — it is `await query; return [rows, rows]`, just with the materialisation hidden inside `.clone()`. We would rather users write `` const rows = await sql`...` `` explicitly when they want to share results, than offer an API that looks like cheap tee-ing but is actually full buffering. Users who want to re-execute the SQL call the tag again; users who want to share rows `await` once and share the `T[]`.

## References

- [postgres.js README](https://github.com/porsager/postgres#queries) — reference for the unified tagged-template pattern.
- [better-sqlite3 Statement API](https://github.com/WiseLibs/better-sqlite3/blob/master/docs/api.md#class-statement) — reference for cardinality-named terminals.
- [tediousjs/node-mssql#1562](https://github.com/tediousjs/node-mssql/issues/1562) — the output-in-recordset bug.
- [tediousjs/node-mssql#1568](https://github.com/tediousjs/node-mssql/issues/1568) — misuse of template literals.
- [ADR-0001: Scope and goals of the v13 rewrite](0001-scope-and-goals.md)
