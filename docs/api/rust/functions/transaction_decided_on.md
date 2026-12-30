[API](../README.md) / transaction\_decided\_on

# Function: transaction\_decided\_on()

```rust
pub fn transaction_decided_on<'a, R>(ctx: &ExecutionContext<'a, '_>, connection: Option<&str>, dialect: crate::tx_options::Dialect, options: &crate::tx_options::TransactionOptions, body: impl Fn(&ExecutionContext<'_, '_>) -> Result<TxDecision<R>, crate::errors::SqlFailure>) -> Result<R, crate::errors::SqlFailure>
```

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

The named-connection form of [`transaction_decided`] (Phase C / #88): the tx's owned connection is
the WRITER of the named `connection` (or the default). Mirrors the TS `withTransactionAsync`'s
`connection?` param. Without a routing config `connection` must be `None` ⇒ byte-identical to
[`transaction_decided`].

## Type Parameters

| Type Parameter |
| ------ |
| `'a` |
| `R` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `&`[`ExecutionContext`](../classes/ExecutionContext.md)`<'a, '_>` |
| `connection` | `Option<&str>` |
| `dialect` | `crate::tx_options::Dialect` |
| `options` | `&crate::tx_options::`[`TransactionOptions`](../classes/TransactionOptions.md) |
| `body` | `impl Fn(&`[`ExecutionContext`](../classes/ExecutionContext.md)`<'_, '_>) -> Result<`[`TxDecision`](../README.md#txdecision)`<R>, crate::errors::`[`SqlFailure`](../classes/SqlFailure.md)`>` |

## Returns

`Result<R, crate::errors::`[`SqlFailure`](../classes/SqlFailure.md)`>`

