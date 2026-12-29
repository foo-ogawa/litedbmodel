[API](../README.md) / F\_\_ExecOptions

# Struct: F\_\_ExecOptions

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

F__ExecOptions is what a statement carries besides its text and values (the declaration's `_ExecOptions`).

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="db"></a> `Db` | `*string` |  | [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go) |
| <a id="parts"></a> `Parts` | `*[]`[`F__StatementPart`](../classes/F__StatementPart.md) |  | [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go) |
| <a id="guard"></a> `Guard` | `*`[`F__CapGuard`](../classes/F__CapGuard.md) |  | [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go) |
| <a id="cast"></a> `Cast` | `*`[`F__CastColumns`](../classes/F__CastColumns.md) |  | [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go) |

