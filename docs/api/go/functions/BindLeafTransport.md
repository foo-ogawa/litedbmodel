[API](../README.md) / BindLeafTransport

# Function: BindLeafTransport()

```go
func BindLeafTransport(exec *ExecutionContext, dialect string) context.Context
```

Defined in: [leaf_transport.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/leaf_transport.go)

BindLeafTransport returns a Go context — derived from the one `exec` rides — that carries `exec` (+ the
dialect for placeholder rendering) to the leaf transport: every bc-generated entry called with it, or
with any context derived from it, issues its statements on `exec`. Bind once per request, with an
ExecutionContext built for that request ([ContextForDBCtx] / [ContextForRoutingCtx] over the request's
context): the ExecutionContext is the request scope, so the writer it used
is that request's alone. A single-DB consumer passes a [ContextForDBCtx] ctx; a routed one a
[ContextForRoutingCtx] ctx, and its reader/writer split, named-DB registry and writer scope then resolve
per statement inside [ExecutionContext.connectionFor] — the leaf issues an INTENT, the ctx picks the
connection.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `exec` | `*`[`ExecutionContext`](../classes/ExecutionContext.md) |
| `dialect` | `string` |

## Returns

`context.Context`

