[API](../README.md) / ClearMiddlewares

# Function: ClearMiddlewares()

```go
func ClearMiddlewares()
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

ClearMiddlewares takes off every middleware registered outside a scope. A scope that is open keeps the ones it started with
until it ends. One middleware is taken off by the function [RegisterMiddleware] returned.

