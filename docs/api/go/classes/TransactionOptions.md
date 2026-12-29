[API](../README.md) / TransactionOptions

# Struct: TransactionOptions

Defined in: [tx_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/tx_options.go)

TransactionOptions is the Phase B tx contract (mirrors v1 `TransactionOptions` in `src/types.ts`
plus the new `isolation`, and the TS/rust `TransactionOptions`). Every field has a stable default
via [DefaultTransactionOptions]; the field names + defaults match the other ports EXACTLY. NB the
zero value is NOT the intended default (a zero RetryLimit would mean "never even try once") — a
caller building options by hand should start from [DefaultTransactionOptions]. The [Transaction]
entry itself normalizes (a zero RetryLimit floors to 1).

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="isolation"></a> `Isolation` | [`IsolationLevel`](../README.md#isolationlevel) | Isolation is the per-transaction isolation level. Issued via [beginStatements] on the tx-owned connection (PostgreSQL: in the BEGIN; MySQL: a SET before it). [IsolationNone] ⇒ the engine default. SQLite has no per-tx level ⇒ passing this on SQLite is an error. | [tx_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/tx_options.go) |
| <a id="retryonerror"></a> `RetryOnError` | `bool` | RetryOnError retries the whole tx on a retryable error (deadlock / serialization / connection). Default true. | [tx_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/tx_options.go) |
| <a id="retrylimit"></a> `RetryLimit` | `int` | RetryLimit is the max attempts before giving up (the FIRST try counts as attempt 1). Default 3. | [tx_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/tx_options.go) |
| <a id="retrydurationms"></a> `RetryDurationMs` | `int` | RetryDurationMs is the backoff base in ms; attempt k waits `RetryDurationMs * 2^(k-1)` (exponential). Default 200. | [tx_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/tx_options.go) |
| <a id="rollbackonly"></a> `RollbackOnly` | `bool` | RollbackOnly ROLLBACKs instead of COMMITting at the end of a SUCCESSFUL body (dry-run / preview): the body runs and its result is returned, but NO change is committed. A body error still ROLLBACKs + re-raises as usual. Default false. | [tx_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/tx_options.go) |
| <a id="connection"></a> `Connection` | `*`[`AcquiredConnection`](../classes/AcquiredConnection.md) | Connection is the connection the transaction runs on, instead of taking one ([DBModel.AcquireConnection], [ConnectionOf]). The transaction does not release it. A connection error on it is not retried, and a deadlock is retried on the same connection. Inside a transaction it is the connection of that transaction, or a failure. | [tx_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/tx_options.go) |

