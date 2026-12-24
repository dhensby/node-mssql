# ADR-0020: Table-valued parameters (TVPs)

- **Status:** Draft (post-v13.0)
- **Date:** 2026-05-03 (revised 2026-12-24)
- **Deciders:** @dhensby

## Context

T-SQL Table-Valued Parameters allow passing a set of rows to a stored procedure as a single parameter. They require a corresponding T-SQL `TYPE AS TABLE` declared at the database level; the procedure parameter is typed against that table type. On the wire, TVPs use the TDS TVP token; inside the procedure, they are read-only result sets.

[ADR-0001](0001-scope-and-goals.md) explicitly defers TVPs to post-v13.0; [ADR-0010](0010-driver-port.md) references them via a `TvpCapable` mixin in the capability-interface alternative. v12 supports TVPs via `sql.TVP` and an imperative `Table` builder.

v13 needs a TVP API that:

- Sits on top of the v13 type system ([ADR-0019](0019-sql-type-system.md)) — TVPs are a kind of `SqlType`, not a separate parameter surface.
- Integrates with the procedure builder ([ADR-0009](0009-stored-procedures-and-prepared-statements.md)) using the existing `.input()` / `.bind()` form.
- Provides type-level inference of the row shape so the call site is typed without restating column types.
- Translates through the driver port ([ADR-0010](0010-driver-port.md)) — both tedious and msnodesqlv8 support TVPs natively.

## Decision

### Type declaration

A TVP type is a tag on the `types` namespace, `types.TableType()`:

```ts
const usersType = types.TableType('app.UsersType', {
  id: types.Int(),
  name: types.NVarChar(50),
  active: types.Bit(),
})
```

- First argument: the T-SQL type name as it exists in the database (schema-qualified if needed). The library does not auto-create the type; this is a wire-binding name. Each part of the name is checked when the tag is called ([ADR-0019](0019-sql-type-system.md)), because the name becomes part of the parameter declaration: one or two parts, each a plain or a `[bracketed]` identifier. Anything else throws `TypeError`.
- Second argument: a column-name → `SqlType` map matching the T-SQL `TYPE AS TABLE` definition.
- Result: a `SqlType<Row[]>` where `Row` is type-inferred from the column map (`{ id: number; name: string; active: boolean }`).

Every column needs its full type. There is no default length, as for every tag in ADR-0019.

The `SqlType<Row[]>` brand composes with the type system from ADR-0019 — TVPs are not a separate parameter API surface, just a parameterised type.

### Binding

A TVP binds like any other typed parameter. For a procedure or a prepared statement, `.input()` declares the type and `.bind()` supplies the rows ([ADR-0009](0009-stored-procedures-and-prepared-statements.md)). There is no form of `.input()` that takes a value:

```ts
await sql.procedure('sp_bulk_users')
  .input('users', usersType)
  .bind({
    users: [
      { id: 1, name: 'Alice', active: true },
      { id: 2, name: 'Bob',   active: false },
    ],
  })
```

`.bind()` gets the value type from the `SqlType<T>` brand, so the row array is typed end-to-end without restating column types at the call site.

A TVP also works in a plain parameterised query. T-SQL accepts a table type as a parameter of `sp_executesql`, which is how a tagged template runs. The value carries its type with `types.typed()`:

```ts
await sql`insert into users select * from ${types.typed(usersType, rows)}`
```

The same wrapper works in the parameter bag of `sql.unsafe()`. The table type must exist in the database in every case.

### Row source

The row source is an `Iterable<Row>`. Arrays satisfy `Iterable`, and so do generators:

```ts
function* generateRows() {
  for (let i = 0; i < 10_000; i++) yield { id: i, name: `user-${i}`, active: true }
}

await sql.procedure('sp_bulk_users')
  .input('users', usersType)
  .bind({ users: generateRows() })
```

The adapter reads the whole source into an array before it sends anything, because tedious accepts only an array of rows. `AsyncIterable` is therefore not accepted: it would look like streaming and would not be. A caller with a large asynchronous source uses bulk load ([ADR-0021](0021-bulk-insert.md)), which does stream. If the native drivers accept a stream later, `AsyncIterable` can be added without breaking anything.

### Driver-port encoding

Drivers MUST encode TVPs to their wire format:

- `tedious` translates the column map and row source to its native `TYPES.TVP` value (columns plus an array of rows).
- `msnodesqlv8` translates to ODBC TVP binding (`SQL_SS_TYPE_TABLE`).

The driver translates at the encoding boundary; the kernel passes the `SqlType<Row[]>` and the rows through unchanged.

Rows are checked before anything is sent, and before a connection is acquired. A row with a value that its column type cannot hold, or with an unknown column, rejects with a `TypeError` that names the parameter, the row index and the column. Nothing is truncated without an error.

An empty array sends a table with no rows. `null` and `undefined` send the default of a table-valued parameter, which is also an empty table: T-SQL has no `NULL` table.

### Release

TVPs are not part of v13.0 ([ADR-0001](0001-scope-and-goals.md)). When they ship, they are a required part of the driver port, because tedious and msnodesqlv8 both support them. If a driver arrives that cannot support them, `TvpCapable` ([ADR-0010](0010-driver-port.md)) is the extension point.

## Consequences

- TVPs are a first-class parameterised `SqlType`, not a separate API surface.
- The procedure builder's `.input()` form handles TVPs without new method signatures.
- Row-type inference flows from the column map to the call site without restating types.
- Row sources are iterables that are read into memory. Large asynchronous sources belong to bulk load.
- Driver-port responsibility is clear: encode the TVP, throw on mismatch, no silent data loss.

## Alternatives considered

**Separate `sql.tvp()` API surface distinct from the type system.** Rejected — duplicates the parameter-declaration shape (`.input` vs `.tvpInput` etc.) and loses type-system integration. Treating TVPs as parameterised `SqlType` keeps one surface.

**Imperative `Table` builder (v12 pattern: `.columns.add(...)`, `.rows.add(...)`).** Rejected — fights the type system. Declarative column maps with type-inferred row shapes are how every modern parameterised-data API in TypeScript expresses this; the imperative form gives up the typing for no benefit.

**Procedures only, no TVPs in tagged templates or `sql.unsafe()`.** This was the first version of this ADR, on the grounds that T-SQL does not support it. That was wrong: `sp_executesql` accepts a parameter of a table type. `types.typed()` already carries an explicit type into those places, so no new API is needed.

**Auto-create the T-SQL `TYPE AS TABLE` from the JS declaration.** Rejected — privilege requirements (DDL access), idempotency, and migration interaction make this a cross-cutting concern that doesn't belong in a connection library. Users declare the type at the schema level using their normal migration tooling and reference it by name.

## Open questions

- `sql.prepare()` — a prepared statement should accept a TVP in the same way, but this has not been tested on either native driver.
- Output TVPs — T-SQL does not allow `OUTPUT` on a table-valued parameter, so `.output('users', usersType)` must be a compile error and a `TypeError` at runtime.

## References

- [ADR-0001: Scope and goals](0001-scope-and-goals.md) — TVPs explicitly deferred to post-v13.0.
- [ADR-0009: Stored procedures and prepared statements](0009-stored-procedures-and-prepared-statements.md) — procedure-builder `.input()` shape.
- [ADR-0010: Driver port](0010-driver-port.md) — `TvpCapable` mixin discussion in capability-interface alternative.
- [ADR-0019: SQL type system and type tags](0019-sql-type-system.md) — `SqlType<T>` foundation.
- v12 TVP API: <https://github.com/tediousjs/node-mssql#table-valued-parameter-tvp>.
- T-SQL TVPs: <https://learn.microsoft.com/en-us/sql/relational-databases/tables/use-table-valued-parameters-database-engine>.
