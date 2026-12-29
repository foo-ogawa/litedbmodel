[API](../README.md) / MiddlewareConfig

# Struct: MiddlewareConfig

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

MiddlewareConfig is the ergonomic hook config [NewMiddleware] consumes (the go analogue of the TS
createMiddleware config): an optional per-scope initial-state factory and the SQL-level Execute hook.
A hook reads its per-scope state via the [MiddlewareHandle.State].

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="newstate"></a> `NewState` | `func() any` | NewState builds a FRESH per-scope state instance (bound lazily on first access WITHIN a scope, so each execution scope gets its own — the isolation the empty-state-map copy guarantees). nil ⇒ the handle carries no state. | [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go) |
| <a id="execute"></a> `Execute` | [`ExecuteFn`](../README.md#executefn) | Execute is the SQL-level hook (v1 `(next, sql, args)` order), adapted to both the read + write seams. nil ⇒ no SQL-level wrapping. | [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go) |
| <a id="methods"></a> `Methods` | `map[`[`MethodKind`](../README.md#methodkind)`]`[`MethodFn`](../README.md#methodfn) | Methods are the method hooks by kind. nil/absent ⇒ no method wrapping. | [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go) |

