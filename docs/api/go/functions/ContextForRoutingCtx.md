[API](../README.md) / ContextForRoutingCtx

# Function: ContextForRoutingCtx()

```go
func ContextForRoutingCtx(goCtx context.Context, routing RoutingConfig) *ExecutionContext
```

Defined in: [exec_context.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/exec_context.go)

ContextForRoutingCtx is a ctx of the databases of routing on a caller-supplied (scoped) context.Context, so
the routed async path resolves the scope's middleware registry at wrap time (Phase D).

## Parameters

| Parameter | Type |
| ------ | ------ |
| `goCtx` | `context.Context` |
| `routing` | [`RoutingConfig`](../classes/RoutingConfig.md) |

## Returns

`*`[`ExecutionContext`](../classes/ExecutionContext.md)

