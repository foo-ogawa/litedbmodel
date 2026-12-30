[API](../README.md) / DefaultTransactionOptions

# Function: DefaultTransactionOptions()

```go
func DefaultTransactionOptions() TransactionOptions
```

Defined in: [tx_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/tx_options.go)

DefaultTransactionOptions returns the Phase B defaults (mirror TS `resolveTxOptions` / rust
`TransactionOptions::default`: RetryOnError=true, RetryLimit=3, RetryDurationMs=200,
RollbackOnly=false, Isolation=none). NB this DIFFERS from the v1 defaults (retry OFF, 100ms) — the
v2 Phase B contract (`tx-options.ts`) is the SSoT the 5 ports mirror, and it defaults retry ON
with a 200ms base.

## Returns

[`TransactionOptions`](../classes/TransactionOptions.md)

