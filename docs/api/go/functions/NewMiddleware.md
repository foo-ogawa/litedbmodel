[API](../README.md) / NewMiddleware

# Function: NewMiddleware()

```go
func NewMiddleware(cfg MiddlewareConfig) *MiddlewareHandle
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

NewMiddleware builds a [MiddlewareHandle] from the ergonomic [MiddlewareConfig] (the go analogue of
the TS createMiddleware). The single Execute closure is adapted to BOTH the read + write SQL seams
(so ONE body observes/logs/times reads AND writes). Per-scope state
is keyed on a fresh token — read it in a hook body via `handle.State(goCtx)`.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `cfg` | [`MiddlewareConfig`](../classes/MiddlewareConfig.md) |

## Returns

`*`[`MiddlewareHandle`](../classes/MiddlewareHandle.md)

