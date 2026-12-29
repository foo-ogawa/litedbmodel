[API](../README.md) / F\_\_WrittenKeys

# Struct: F\_\_WrittenKeys

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

F__WrittenKeys is what a write on MySQL yields the primary keys of its rows by (`_WrittenKeys`).

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="idcolumn"></a> `IdColumn` | `string` |  | [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go) |
| <a id="before"></a> `Before` | `*`[`F__KeyRead`](../classes/F__KeyRead.md) |  | [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go) |
| <a id="after"></a> `After` | `*`[`F__KeyRead`](../classes/F__KeyRead.md) |  | [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go) |
| <a id="anchorsql"></a> `AnchorSql` | `string` |  | [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go) |
| <a id="counted"></a> `Counted` | `bool` |  | [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go) |
| <a id="skipsduplicate"></a> `SkipsDuplicate` | `bool` |  | [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go) |
| <a id="duplicates"></a> `Duplicates` | `*`[`F__KeyRead`](../classes/F__KeyRead.md) |  | [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go) |

