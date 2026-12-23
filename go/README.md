# litedbmodel/go

The Go leg of the litedbmodel v2 SCP multi-language runtime. It is the shared runtime a
`bc generate`d native module binds to — semantics-identical to the TS reference (`src/scp`).

**Status: implemented.** There is no litedbmodel-owned bundle/read-graph/tx-plan execution (the
self-built `SqlBundle`/`ReadGraph` surface was removed in #227): a BC-generated native module drives
the closed-set orchestration and calls this package's functions directly. The leg passes the full frozen
conformance corpus (SQL byte-for-byte across all three dialects) against real in-proc SQLite + the
live PG/MySQL cross-language pass.

## What it does

- **`litedbmodel_runtime/`** — the shared runtime the generated native module binds to:
  - `query.go` / `row.go` — what a generated module calls with ordinary arguments: `Query` (rows one at a time),
    `QueryRow` (at most one), `QueryOne` (exactly one), `Exec`, and the column readers of `Row` (`Int`, `OptText`, …).
  - `leaf_transport.go` — `BindLeafTransport`, which puts the connection and the dialect a module runs on in its
    context, plus the render-layer placeholder resolution (`?`→`$N`
    quote-aware + the deferred PG array-cast) that a statement's final SQL passes through.
  - `exec_context.go` / `middleware.go` — the `ExecutionContext` + the central `Execute`/`Run`/
    `RunGuarded` seam every SQL funnels through, and the middleware chain.
  - `connection_routing.go` / `pool_factory.go` / `livedb.go` — connection routing / reader-writer
    pool / writer-sticky / per-execution tx ownership, and the live PG/MySQL drivers.
  - `dialect.go` — the closed dialect strategy (SSoT): `orderByNulls` (native NULLS for PG/SQLite,
    `IS NULL` emulation for MySQL), the placeholder finalize form — ported from `src/scp/dialect.ts`.
  - `wire/` — the value and failure types a generated module shares with this package.
  - `postgres.go` / `mysqlstmt.go` / `sqldb.go` — what makes the drivers answer alike: the PostgreSQL connections that
    read the server's text, the MySQL statements prepared per argument types, the `database/sql` seam and value
    marshalling.
  - `errors.go` / `value.go` — the mapping of a database's error codes to `SqlFailure` (`SqlFailureOf`), and the
    whole-number test.
  - `runtime.go` — the package doc + the `Version` constant (the in-source version mirror).

## Connections

`OpenPostgres`, `OpenMysql` and `OpenSqlite` return a `*sql.DB` for `ContextForDB`. One you open yourself with
`sql.Open` works too, with these differences:

- `mysql`: MySQL has no `RETURNING`, which `OpenMysql` emulates. A write with `RETURNING` fails with a syntax error, and
  writes nothing. The rows affected by an `UPDATE` do not include the ones that already had the values, unless the DSN
  has `clientFoundRows=true`.
- `pgx`: a `TIMESTAMPTZ` is returned in UTC, not in the session's time zone.

On PostgreSQL, a finite number too large for a `REAL` (beyond about ±3.4e38) is stored as `Infinity` or `-Infinity`, in a
`REAL[]` too, and the write succeeds. Declare the column `DOUBLE PRECISION`, or check the range before you write.

## Failures

`SqlFailureOf(err)` finds the failure of the database in an error, with its `Kind` and the violated `Constraint` (see
"Database Failures" in the [README](../README.md)). The error may hold values of the row: MySQL names them in the message
(`Duplicate entry 'a@b.c' for key …`), PostgreSQL in the `Detail` of `*pgconn.PgError` (`Key (email)=(a@b.c) already exists.`).
Log the `Kind` and the `Constraint` where such values must not appear.

## Transactions

A write of a generated module runs only in a transaction. Outside one it fails before any SQL is sent: `SqlFailureOf(err)`
has the `Kind` `write_outside_transaction`. Call it inside `Transaction`, with a context bound to the `tx` that
`Transaction` hands to its function:

```go
exec := rt.ContextForDB(db)
_, err := rt.Transaction(exec, "postgres", rt.DefaultTransactionOptions(), func(tx *rt.ExecutionContext) (any, error) {
	ctx := rt.BindLeafTransport(tx, "postgres") // tx, not exec
	if _, err := userrepo.CreateUser(ctx, &id, &name); err != nil {
		return nil, err // rolls back
	}
	return postrepo.CreatePost(ctx, &postID, &id, &title)
})
```

- A write called with a context bound to `exec` fails inside the function too: that context is not in the transaction.
- A read needs no transaction. Inside one, read with the context of `tx` to see what the transaction wrote.
- With a reader and a writer, every statement of a transaction runs on the writer.
- In `WithReadOnly()` and `WithWriter()` a write fails with the `Kind` `write_in_read_only_context`.
- A transaction you began yourself counts when you pass its `*sql.Tx` to `ContextForDB`: you commit it or roll it back, and
  `Transaction` fails in it. One you began with `db.Exec("BEGIN")` does not count: `database/sql` may run the next
  statement on another connection.
- SQL you run yourself with `Run`, `Execute` or `RawExecute` is not checked.
- A middleware sees every statement, `BEGIN`, `COMMIT` and `ROLLBACK` included, and need not call `next`. A transaction whose
  `COMMIT` is not passed on is not committed: it is rolled back, although `Transaction` returns the value of its function.
- On a PostgreSQL driver you wrapped, `Transaction` does not see that the server answered the `COMMIT` with a rollback, which it
  does after a failed statement, and returns no error. Return the error of every statement from the function.

## bc runtime-core is CONSUMED, not reimplemented

The generic Expression-IR evaluation AND the plan/map/wire/output orchestration live in the
bc-GENERATED native module (compiled from the declared endpoints), which calls this package by
straight-line native code. The runtime delegates to the shared common core
`github.com/foo-ogawa/behavior-contracts/go`, **consumed via the published VCS tag `go.mod` pins**
(mirroring graphddb). No local `replace` onto a sibling checkout — the `check-no-local-deps` gate
forbids `../`-escaping deps.

behavior-contracts is a **private** repo: `go build` needs `GOPRIVATE=github.com/foo-ogawa/*` plus
authenticated git access (wired in `.github/workflows/conformance.yml`, mirroring graphddb's go
leg). The in-proc SQLite is the pure-Go `modernc.org/sqlite` driver (no cgo).

## Versioning

Go publishes by VCS tag, not a manifest version field. `scripts/sync-versions.mjs` mirrors
`package.json`'s version into the `Version` constant in `runtime.go`; the release tag is
`go/v<version>`.
