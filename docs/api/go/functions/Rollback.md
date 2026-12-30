[API](../README.md) / Rollback

# Function: Rollback()

```go
func Rollback() TxDecision
```

Defined in: [exec_context.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/exec_context.go)

Rollback is the (non-error) ROLLBACK decision (the tx's owned connection rolls back, then the
body's value returns — a legitimate gate short-circuit).

## Returns

[`TxDecision`](../classes/TxDecision.md)

