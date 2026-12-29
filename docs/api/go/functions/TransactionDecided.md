[API](../README.md) / TransactionDecided

# Function: TransactionDecided()

```go
func TransactionDecided[R any](ctx *ExecutionContext, dialectName string, options TransactionOptions, body func(txCtx *ExecutionContext) (R, TxDecision, error)) (R, error)
```

Defined in: [exec_context.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/exec_context.go)

TransactionDecided is the [TxDecision]-returning form of [Transaction] (Phase B / #83): `body`
decides COMMIT vs ROLLBACK (a gate short-circuit returns a [Rollback] decision with committed:false
— a legitimate non-error outcome), an error always rolls back + retries/re-raises. A gate-first body
(one that returns a [Rollback] decision on a failed gate) short-circuits correctly while still
JOINING a user Transaction().

Handles the three Phase B concerns the plain [WithTransactionDecided] does not:
 1. nested-join — if ctx.InTransaction() is already true (an outer Transaction() pinned a
    connection), run `body` on the OUTER ctx with NO new BEGIN/COMMIT/acquire (the inner body is
    part of the outer physical tx; an inner error propagates and rolls back the WHOLE tx);
 2. RollbackOnly — a successful Commit(r) is rewritten to Rollback(r) (the body result is returned
    but NO change commits — dry-run/preview);
 3. retry — a retryable failure (deadlock / serialization / connection error, via
    [isRetryableTxError]) re-runs the WHOLE boundary on a FRESH owned *sql.Conn (re-issuing BEGIN
    through the seam), up to RetryLimit, with exponential backoff RetryDurationMs · 2^(k-1). A
    non-retryable error re-raises immediately. After a connection error the fresh connection is one
    that passed a `SELECT 1` probe ([ExecutionContext.acquireTxConnection]).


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
| `body` | `func(txCtx *`[`ExecutionContext`](../classes/ExecutionContext.md)`) (R,`[`TxDecision`](../classes/TxDecision.md)`, error)` |

## Returns

`(R, error)`

