[API](../README.md) / WithEmptyMiddlewareScope

# Function: WithEmptyMiddlewareScope()

```go
func WithEmptyMiddlewareScope[R any](parent context.Context, fn func(scopeCtx context.Context) (R, error)) (R, error)
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

WithEmptyMiddlewareScope is [WithMiddlewareScope] without the middlewares registered outside it: the scope starts with
none, and has those registered inside it. The logger of [DBModel.SetConfig] stays.

## Type Parameters

| Type Parameter |
| ------ |
| `R` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `parent` | `context.Context` |
| `fn` | `func(scopeCtx context.Context) (R, error)` |

## Returns

`(R, error)`

