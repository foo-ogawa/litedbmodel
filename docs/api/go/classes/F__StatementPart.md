[API](../README.md) / F\_\_StatementPart

# Struct: F\_\_StatementPart

Defined in: [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go)

F__StatementPart is a part of a statement whose items may be left out (`_StatementPart`).

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="lead"></a> `Lead` | `string` |  | [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go) |
| <a id="join"></a> `Join` | `string` |  | [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go) |
| <a id="items"></a> `Items` | `[]`[`F__PartItem`](../classes/F__PartItem.md) |  | [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go) |
| <a id="tail"></a> `Tail` | `string` |  | [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go) |
| <a id="tailparams"></a> `TailParams` | `[]any` |  | [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go) |
| <a id="needed"></a> `Needed` | `bool` |  | [query.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/query.go) |

