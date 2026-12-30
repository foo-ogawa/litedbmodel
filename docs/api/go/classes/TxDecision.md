[API](../README.md) / TxDecision

# Struct: TxDecision

Defined in: [exec_context.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/exec_context.go)

TxDecision is the body's decision about how to end the transaction — so a body can legitimately
ROLLBACK and STILL return a value (the gate short-circuit: a failed gate rolls back but is NOT an
error, it returns committed:false). An error from the body always rolls back + re-raises regardless.

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="rollback"></a> `Rollback` | `bool` | Rollback true ⇒ ROLLBACK the owned connection (a legitimate non-error outcome, e.g. a gate short-circuit); false ⇒ COMMIT. | [exec_context.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/exec_context.go) |

