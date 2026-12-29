[API](../README.md) / with\_transaction\_decided

# Function: with\_transaction\_decided()

```rust
pub fn with_transaction_decided<'a, R>(ctx: &ExecutionContext<'a, '_>, body: impl FnOnce(&ExecutionContext<'_, '_>) -> Result<TxDecision<R>, crate::errors::SqlFailure>) -> Result<R, crate::errors::SqlFailure>
```

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

Run `body` inside a transaction with **per-execution connection ownership** (§3, the concurrent-tx
fix). This is the general form: `body` decides COMMIT vs ROLLBACK (see [`TxDecision`]); an `Err`
always rolls back and re-raises.

  1. acquire ONE connection via [`Driver::begin_tx`] (the tx's exclusive connection; BEGIN issued
     on it), the rust analogue of v1 `PoolTransaction`;
  2. pin it into a tx-scoped [`ExecutionContext`] so EVERY statement `body` issues of the tx's own database
     resolves THAT connection via `connection_for` — never a fresh pooled one, and a statement
     naming a DIFFERENT database is rejected instead;
  3. run `body(&tx_ctx)` → COMMIT / ROLLBACK on the OWNED connection per the returned decision; on
     any `Err` ROLLBACK (best-effort) and re-raise;
  4. the owned connection is released — back to the pool, or destroyed when it was never proven
     clean — from the ONE release point ([`TxGuard`]), on every path out INCLUDING a panicking body.

Concurrent calls each acquire a DISTINCT connection, so their writes never cross-talk — the
isolation the shared-slot model (a driver-global `Mutex<Option<writer>>`) violated. This mirrors
the TS `withTransactionAsync` reference (#75).

## Type Parameters

| Type Parameter |
| ------ |
| `'a` |
| `R` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `&`[`ExecutionContext`](../classes/ExecutionContext.md)`<'a, '_>` |
| `body` | `impl FnOnce(&`[`ExecutionContext`](../classes/ExecutionContext.md)`<'_, '_>) -> Result<`[`TxDecision`](../README.md#txdecision)`<R>, crate::errors::`[`SqlFailure`](../classes/SqlFailure.md)`>` |

## Returns

`Result<R, crate::errors::`[`SqlFailure`](../classes/SqlFailure.md)`>`

