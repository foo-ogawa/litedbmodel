[API](../README.md) / WithMiddlewareScope

# Function: WithMiddlewareScope()

```go
func WithMiddlewareScope[R any](parent context.Context, fn func(scopeCtx context.Context) (R, error)) (R, error)
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

WithMiddlewareScope runs `fn` with an ISOLATED middleware registry scoped to a child context.Context
(concurrent-request/goroutine isolation, design §4). The scope seeds a COPY of the currently-visible
registry's STACK (so app-wide registrations remain in effect) but an EMPTY state map (so per-request
state never bleeds across concurrent scopes — the TS M5 guarantee). Any [RegisterMiddleware] /
per-request state inside `fn` mutates ONLY this scope — two concurrent WithMiddlewareScope bodies
never see each other's middleware. `fn` receives the SCOPED context; thread it into your
[ContextForDBCtx] / [ContextForRoutingCtx] so the seam resolves THIS scope's registry.

The scope inherits deadlines and cancellation from parent. A nil parent selects a background context.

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

