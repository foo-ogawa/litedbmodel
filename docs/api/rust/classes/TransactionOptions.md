[API](../README.md) / TransactionOptions

# Struct: TransactionOptions

Defined in: [src/tx_options.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/tx_options.rs)

Options for a transaction (the Phase B contract; mirrors v1 `TransactionOptions` in `types.rs`
plus the new `isolation`, and the TS `TransactionOptions`). Every field has a stable default via
[`TransactionOptions::default`]; the field names + defaults match the other ports EXACTLY.

## Implements

- `Debug`
- `Clone`
- `Default`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="isolation"></a> `isolation` | `Option<`[`IsolationLevel`](../README.md#isolationlevel)`>` | Per-transaction isolation level. Issued via [`isolation_prelude`] on the tx-owned connection (PG: on BEGIN; MySQL: a preceding SET). `None` ⇒ the engine default. SQLite has no per-tx level ⇒ passing this on SQLite is an error. | [src/tx_options.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/tx_options.rs) |
| <a id="retry_on_error"></a> `retry_on_error` | `bool` | Retry the whole tx on a retryable error (deadlock / serialization / connection). Default true. | [src/tx_options.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/tx_options.rs) |
| <a id="retry_limit"></a> `retry_limit` | `u32` | Max attempts before giving up (the FIRST try counts as attempt 1). Default 3. | [src/tx_options.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/tx_options.rs) |
| <a id="retry_duration_ms"></a> `retry_duration_ms` | `u64` | Backoff base in ms; attempt k waits `retry_duration_ms * 2^(k-1)` (exponential). Default 200. | [src/tx_options.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/tx_options.rs) |
| <a id="rollback_only"></a> `rollback_only` | `bool` | ROLLBACK instead of COMMIT at the end of a SUCCESSFUL body (dry-run / preview): the body runs and its result is returned, but NO change is committed. A body error still ROLLBACKs + re-raises as usual. Default false. | [src/tx_options.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/tx_options.rs) |
| <a id="connection"></a> `connection` | `Option<crate::`[`AcquiredConnection`](../classes/AcquiredConnection.md)`>` | The connection the transaction runs on, instead of taking one ([`crate::DBModel::acquire_connection`]). The transaction does not release it. A connection error on it is not retried, and a deadlock is retried on the same connection. Inside a transaction it is the connection of that transaction, or a failure. | [src/tx_options.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/tx_options.rs) |

