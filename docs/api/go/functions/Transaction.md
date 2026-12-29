[API](../README.md) / Transaction

# Function: Transaction()

```go
func Transaction[R any](ctx *ExecutionContext, dialectName string, options TransactionOptions, body func(txCtx *ExecutionContext) (R, error)) (R, error)
```

Defined in: [exec_context.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/exec_context.go)

Transaction is **the public user-controlled transaction boundary** (#86, go port of the TS
`transaction` / rust `transaction`) — the REAL transaction feature v2 was missing.
`Transaction(ctx, dialect, options, body)` opens ONE boundary the caller wraps around MULTIPLE
arbitrary operations so they commit or roll back TOGETHER. An application opens it on the configured
database with [DBModel.Transaction] and calls the generated methods inside:

	// a transaction is a connection scope of its own
	err = litedbmodel_runtime.DBModel.Transaction(ctx, func(ctx context.Context) error {
		user, err := repo.FindUnique(ctx, "ann@example.com")
		if err != nil {
			return err
		}
		_, err = repo.Update(ctx, user.Id, "Anne")
		return err
	})

# What it does (v1 `DBModel.transaction` :2787 parity, on the SCP seam)

It checks out ONE owned connection FROM THE CTX (the WRITER pool of the db that ctx names — see
[ExecutionContext.WithConnectionName] for a multi-DB target — else the primary db's
*sql.Conn), issues the isolation-aware BEGIN as REAL SQL THROUGH
the seam ([beginStatements]: PG `BEGIN ISOLATION LEVEL …`; MySQL a preceding `SET TRANSACTION
ISOLATION LEVEL …` then `BEGIN`), pins that connection into a tx-scoped [ExecutionContext], runs
`body(txCtx)`, then COMMITs (or ROLLBACKs on a body error / options.RollbackOnly) — also THROUGH the
seam, so a registered middleware OBSERVES the runtime tx-control — with the #81 retry loop (deadlock
/ serialization / connection error) wrapped around the WHOLE boundary, a FRESH owned *sql.Conn per
attempt (re-issuing BEGIN through the seam each time). It drives [withTransactionDecidedIsolated] per
attempt (the ONE mechanism).

# The ambient-tx JOIN — how operations participate (the core #86 fix; go = explicit ctx)

`body` receives the tx-scoped ctx EXPLICITLY (the go-idiomatic decision — no task-local; the TS
pins it in an async-local, go/rust thread it by argument). Every operation `body` issues receives
THAT ctx: a write via the write seam (after [checkWrite]), a read via the read seam. Because that ctx's
InTransaction() is already true (a connection is pinned), the write's own tx-bracketing DETECTS
the ambient tx and JOINS it — running its statements on the pinned owned *sql.Conn WITHOUT opening
its own BEGIN/COMMIT (see [TransactionDecided]'s nested-join). So N operations inside one
Transaction() produce exactly ONE BEGIN + ONE COMMIT on ONE connection. Outside a Transaction()
the ctx's InTransaction() is false, so [checkWrite] rejects a bare write with
[writeOutsideTransaction].

NESTED Transaction() joins the outer (one physical BEGIN/COMMIT; an inner error rolls back the
WHOLE tx). Isolation/retry/RollbackOnly options on a nested call are IGNORED (the outer owns them).

## Type Parameters

| Type Parameter |
| ------ |
| `R` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `*`[`ExecutionContext`](../classes/ExecutionContext.md) |
| `dialectName` | `string` |
| `options` | [`TransactionOptions`](../classes/TransactionOptions.md) |
| `body` | `func(txCtx *`[`ExecutionContext`](../classes/ExecutionContext.md)`) (R, error)` |

## Returns

`(R, error)`

