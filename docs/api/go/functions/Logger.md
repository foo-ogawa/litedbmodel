[API](../README.md) / Logger

# Function: Logger()

```go
func Logger(opts LoggerOptions) *MiddlewareHandle
```

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

Logger is the standard **Logger middleware** (design §4): a
SQL-level hook that records the SQL, its params, and the wall-clock duration each statement takes.
EVERY statement through the seam — read, write, tx-control, relation-batch — is logged (it is an
execute-level hook). Register it via [RegisterMiddleware] with `Logger(opts).Descriptor()`; read the
per-scope history via `Logger(opts)` handle's `.State(goCtx).(*LoggerState).Entries()`. Timing
brackets the `next` call, so it measures the connection execute (chain remainder included).

The log history lives on the handle's per-scope State ([LoggerState]), so concurrent scopes each
collect their OWN entries (isolated) — the go analogue of the TS scope-local entries list. Outside a
[WithMiddlewareScope] no entry is kept; the Sink still sees each one.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `opts` | [`LoggerOptions`](../classes/LoggerOptions.md) |

## Returns

`*`[`MiddlewareHandle`](../classes/MiddlewareHandle.md)

