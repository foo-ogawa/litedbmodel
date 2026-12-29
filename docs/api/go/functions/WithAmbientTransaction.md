[API](../README.md) / WithAmbientTransaction

# Function: WithAmbientTransaction()

```go
func WithAmbientTransaction(ctx context.Context, body func(txCtx context.Context) error) error
```

Defined in: [leaf_transport.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/leaf_transport.go)

WithAmbientTransaction runs `body` inside ONE transaction on the ExecutionContext `ctx` is bound to
([BindLeafTransport]), handing `body` a context DERIVED from `ctx` and bound to the tx-scoped
ExecutionContext — so a bc-generated entry called with `txCtx` (which reaches its connection only
through [ExecuteSQL]) executes every statement of the tx's own database (an unnamed one, or one naming
that database) ON the transaction. BEGIN → body(txCtx) → COMMIT on ok / ROLLBACK on a body error
(atomicity). `ctx` itself is not changed: a statement issued with it — or with any other request's
context — still runs off the transaction, which is what keeps concurrent goroutines apart. This is the
CONSUMER's tx-boundary responsibility (NOT a bc feature, NOT emitted into the generated runner); it adds
NO tx engine — it reuses the existing tx combinator ([withTransaction], which owns BEGIN/COMMIT/ROLLBACK
through the central seam, acquires the tx's owned connection from the ctx's WRITER pool and
leaves the scope on that writer). WHICH connection the transaction opens on is therefore the same question the
bound ctx already answers for every statement — taking a `db` here instead let a routed covered plane
BEGIN outside its own routing (#215). Go twin of the rust `with_ambient_transaction` leaf.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `context.Context` |
| `body` | `func(txCtx context.Context) error` |

## Returns

`error`

