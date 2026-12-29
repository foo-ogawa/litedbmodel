[API](../README.md) / RunMethod

# Function: RunMethod()

```go
func RunMethod(goCtx context.Context, kind MethodKind, model any, core func(args ...any) (any, error), args ...any) (any, error)
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

RunMethod runs an ORM operation of KIND `kind` through the current scope's method hooks, then executes
`core`. The hooks fold first-registered-outermost, each getting `(model, next, args…)`; a hook may time
`next` or short-circuit. NO hook for this kind ⇒ `core(args…)` verbatim. `goCtx` resolves the scope
registry.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `goCtx` | `context.Context` |
| `kind` | [`MethodKind`](../README.md#methodkind) |
| `model` | `any` |
| `core` | `func(args ...any) (any, error)` |
| `...args` | `...any` |

## Returns

`(any, error)`

