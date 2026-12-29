[API](../README.md) / ContextForDBCtx

# Function: ContextForDBCtx()

```go
func ContextForDBCtx(goCtx context.Context, db SQLDB) *ExecutionContext
```

Defined in: [exec_context.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/exec_context.go)

ContextForDBCtx wraps a raw SQLDB riding a caller-supplied context.Context (Phase D: a scoped Go
context carrying a per-request middleware registry via [WithMiddlewareScope]). The middleware chain
resolves THAT context's scope registry at wrap time, so a middleware registered inside the scope is
seen and concurrent scopes stay isolated. Primary = db, no pinned tx connection, a single DB.
A context of a net/http request (it carries http.ServerContextKey) also begins the connection scope of that
request, ended with the request's context; inside [Middleware.Run] it joins the scope Run began.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `goCtx` | `context.Context` |
| `db` | [`SQLDB`](../interfaces/SQLDB.md) |

## Returns

`*`[`ExecutionContext`](../classes/ExecutionContext.md)

