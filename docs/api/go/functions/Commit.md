[API](../README.md) / Commit

# Function: Commit()

```go
func Commit() TxDecision
```

Defined in: [exec_context.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/exec_context.go)

Commit is the COMMIT decision (the tx's owned connection commits, then the body's value returns).

## Returns

[`TxDecision`](../classes/TxDecision.md)

