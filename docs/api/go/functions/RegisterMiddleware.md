[API](../README.md) / RegisterMiddleware

# Function: RegisterMiddleware()

```go
func RegisterMiddleware(goCtx context.Context, mw *MiddlewareDescriptor) func()
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

RegisterMiddleware registers `mw` on the registry the given Go context sees (the per-scope one
inside a [WithMiddlewareScope], else the process-global default). Returns an un-register fn (v1
DBModel.use). This is the **native registration** surface (design §4 "native 側でも登録可"): a go
caller builds its own descriptor (or a [NewMiddleware] handle) and appends it to the ctx chain.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `goCtx` | `context.Context` |
| `mw` | `*`[`MiddlewareDescriptor`](../classes/MiddlewareDescriptor.md) |

## Returns

`func()`

