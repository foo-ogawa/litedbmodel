[API](../README.md) / MiddlewareDescriptor

# Struct: MiddlewareDescriptor

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

MiddlewareDescriptor is a registered middleware: its (optional) SQL-level read/write hooks
and a per-scope STATE factory. [RegisterMiddleware] registers ONE of these.
Build one directly, or via the ergonomic [MiddlewareConfig] + [NewMiddleware].

The read + write SQL hooks are the go homogeneous-per-result-type split of the TS single generic
`execute` hook (the seam folds rows and run-summaries in separate monomorphic chains): a middleware
that observes/logs both supplies both (the SAME body over the two result types) — see [NewMiddleware],
which derives both from ONE ergonomic execute closure.

The SQL hooks are STATE-AWARE (design §4 per-scope isolation): a hook needing per-scope state carries
a `token` + `newState`, and the registry binds the resolved scope-local state into the hook body at
fold time (via [Registry.sqlMiddlewares], which knows the wrap's Go context). A [ReadMiddleware] /
[WriteMiddleware] built directly (no state) uses SQLRead/SQLWrite; a [NewMiddleware] handle populates
the state-aware SQLReadState/SQLWriteState + token/newState.

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="sqlread"></a> `SQLRead` | [`ReadMiddleware`](../README.md#readmiddleware) | SQLRead is a stateless SQL-level hook over the READ seam ([Rows] results). nil ⇒ not wrapped. | [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go) |
| <a id="sqlwrite"></a> `SQLWrite` | [`WriteMiddleware`](../README.md#writemiddleware) | SQLWrite is a stateless SQL-level hook over the WRITE seam (RunInfo results). nil ⇒ not wrapped. | [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go) |
| <a id="sqlreadstate"></a> `SQLReadState` | `func(state any, sql string, args []any, next`[`SeamNext`](../README.md#seamnext)`[`[`Rows`](../classes/Rows.md)`]) (`[`Rows`](../classes/Rows.md)`, error)` | SQLReadState / SQLWriteState are the state-aware SQL hooks (the resolved per-scope state is passed in as the first arg). Populated by [NewMiddleware]; the registry binds `state` per wrap. | [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go) |
| <a id="sqlwritestate"></a> `SQLWriteState` | `func(state any, sql string, args []any, next`[`SeamNext`](../README.md#seamnext)`[`[`RunInfo`](../classes/RunInfo.md)`]) (`[`RunInfo`](../classes/RunInfo.md)`, error)` |  | [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go) |
| <a id="methods"></a> `Methods` | `map[`[`MethodKind`](../README.md#methodkind)`]`[`MethodHook`](../README.md#methodhook) | Methods are the method hooks by kind. nil/absent ⇒ not wrapped. | [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go) |

