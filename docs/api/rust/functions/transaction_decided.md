[API](../README.md) / transaction\_decided

# Function: transaction\_decided()

```rust
pub fn transaction_decided<'a, R>(ctx: &ExecutionContext<'a, '_>, dialect: crate::tx_options::Dialect, options: &crate::tx_options::TransactionOptions, body: impl Fn(&ExecutionContext<'_, '_>) -> Result<TxDecision<R>, crate::errors::SqlFailure>) -> Result<R, crate::errors::SqlFailure>
```

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

The [`TxDecision`]-returning form of [`transaction`] (Phase B / #82): `body` decides COMMIT vs
ROLLBACK (a gate short-circuit returns [`TxDecision::Rollback`] with `committed:false` — a
legitimate non-error outcome), an `Err` always rolls back + retries/re-raises. This is what the
generated write-tx executor drives, so a
gate-first plan run inside a user `transaction()` short-circuits correctly while still JOINING.

Handles the three Phase B concerns the plain [`with_transaction_decided`] does not:
  1. **nested-join** — if `ctx.in_transaction()` is already true (an outer `transaction()` pinned a
     connection), run `body` on the OUTER ctx with NO new BEGIN/COMMIT/acquire (the inner body is
     part of the outer physical tx; an inner error propagates and rolls back the WHOLE tx);
  2. **rollback_only** — a successful `Commit(r)` is rewritten to `Rollback(r)` (the body result is
     returned but NO change commits — dry-run/preview);
  3. **retry** — a retryable failure (deadlock / serialization / connection error, via
     [`crate::tx_options::is_retryable_tx_error`]) re-runs the WHOLE boundary on a FRESH owned
     connection, up to `retry_limit`, with exponential backoff `retry_duration_ms · 2^(k-1)`. A
     non-retryable error re-raises immediately. After a connection error the fresh connection is
     one that passed a `SELECT 1` probe ([`acquire_tx_connection`]).

## Type Parameters

| Type Parameter |
| ------ |
| `'a` |
| `R` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `&`[`ExecutionContext`](../classes/ExecutionContext.md)`<'a, '_>` |
| `dialect` | `crate::tx_options::Dialect` |
| `options` | `&crate::tx_options::`[`TransactionOptions`](../classes/TransactionOptions.md) |
| `body` | `impl Fn(&`[`ExecutionContext`](../classes/ExecutionContext.md)`<'_, '_>) -> Result<`[`TxDecision`](../README.md#txdecision)`<R>, crate::errors::`[`SqlFailure`](../classes/SqlFailure.md)`>` |

## Returns

`Result<R, crate::errors::`[`SqlFailure`](../classes/SqlFailure.md)`>`

