[API](../README.md) / with\_ambient\_transaction

# Function: with\_ambient\_transaction()

```rust
pub fn with_ambient_transaction<R>(ctx: &crate::seam::ExecutionContext<'_, '_>, body: impl FnOnce() -> Result<R, crate::wire::BehaviorError>) -> Result<R, crate::wire::BehaviorError>
```

Defined in: [src/leaves.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/leaves.rs)

Run `body` inside a transaction on `ctx`, with the tx-scoped ctx installed as the ambient so a
covered runner's `execute_sql` executes ON the transaction: `Ok` ⇒ COMMIT, `Err` ⇒ ROLLBACK + the
body error re-raised (the atomicity guarantee). This is the covered plane's tx boundary — the
runtime owns it (the generated runner emits NO BEGIN/COMMIT).

The transaction itself is the CENTRAL one ([`seam::with_transaction_decided`], the same
mechanism the public [`seam::transaction`] boundary drives), so the covered plane gets what
running its own BEGIN/COMMIT never did: the owned connection is acquired from the ctx's WRITER pool
([`ExecutionContext::tx_driver`] → `acquire_tx`), the tx-control is issued THROUGH the seam (a
registered middleware OBSERVES the BEGIN/COMMIT/ROLLBACK), the connection is released — destroyed
when poisoned — and the scope that ran the covered tx
reads from the writer after it (read-your-writes). Duplicating any of that here is what #215 removed.

The body's failure is a [`BehaviorError`] and the boundary transports [`SqlFailure`], so a body
error rides out as the boundary's non-error [`TxDecision::Rollback`] value: the ROLLBACK is
seam-issued exactly as an `Err` would issue it and nothing commits. The ORIGINAL error is what
surfaces — ALWAYS, and that is why it is also held HERE: the boundary DISCARDS a `Rollback` value
when the seam-issued ROLLBACK itself fails (right for the gate short-circuit that arm was written
for, where that failure is the only error there is), which would otherwise let a broken connection
MASK the failure the covered plane must re-raise. go returns `bodyErr` whatever its ROLLBACK did
(`exec_context.go:676-683`) and the TS rethrows the caught `error` (`exec-context.ts:594-601`); the
covered plane says the same thing in all three. A failure of the tx-control itself (BEGIN / COMMIT /
ROLLBACK) with NO body error arrives as a `SqlFailure` and is mapped to the leaf transport's one
error channel.

## Type Parameters

| Type Parameter |
| ------ |
| `R` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `&crate::seam::`[`ExecutionContext`](../classes/ExecutionContext.md)`<'_, '_>` |
| `body` | `impl FnOnce() -> Result<R, crate::wire::`[`BehaviorError`](../classes/BehaviorError.md)`>` |

## Returns

`Result<R, crate::wire::`[`BehaviorError`](../classes/BehaviorError.md)`>`

