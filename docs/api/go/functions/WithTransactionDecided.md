[API](../README.md) / WithTransactionDecided

# Function: WithTransactionDecided()

```go
func WithTransactionDecided[R any](ctx *ExecutionContext, body func(txCtx *ExecutionContext) (R, TxDecision, error)) (R, error)
```

Defined in: [exec_context.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/exec_context.go)

WithTransactionDecided runs `body` inside a transaction with **per-execution connection ownership**
(§3, the concurrent-tx fix). This is the general form: `body` decides COMMIT vs ROLLBACK (see
[TxDecision]); a non-nil error from `body` always rolls back and re-raises.

 1. check out ONE OWNED connection from the CTX ([ExecutionContext.acquireTxConnection] — the routed
    WRITER pool, or the primary db's *sql.Conn; NO BEGIN yet), the Go analogue of v1 PoolTransaction;
 2. pin it into a tx-scoped [ExecutionContext] so EVERY statement `body` issues of the tx's own database
    resolves THAT connection via connectionFor — never a fresh pooled one, and a statement
    naming a DIFFERENT database is rejected instead;
 3. issue the isolation-aware BEGIN THROUGH the seam ([seamRun] on the pinned conn) so it is
    middleware-visible; run body(txCtx) → COMMIT / ROLLBACK THROUGH the seam per the returned
    decision; on any error ROLLBACK (best-effort) and re-raise;
 4. release the owned connection back to the pool it came from — or DESTROY it when the transaction
    did not end in a completed COMMIT/ROLLBACK (a failed BEGIN/ROLLBACK, a panicking body) — see
    [ExecutionContext.acquireTxConnection] / [releaseSQLConn].

Concurrent calls each own a DISTINCT connection, so their writes never cross-talk — the isolation a
shared-slot model would violate. This mirrors the TS withTransactionAsync (#75) / rust
with_transaction_decided (#76). See [withTransactionDecidedIsolated] for the seam-visible tx-control.

## Type Parameters

| Type Parameter |
| ------ |
| `R` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `*`[`ExecutionContext`](../classes/ExecutionContext.md) |
| `body` | `func(txCtx *`[`ExecutionContext`](../classes/ExecutionContext.md)`) (R,`[`TxDecision`](../classes/TxDecision.md)`, error)` |

## Returns

`(R, error)`

