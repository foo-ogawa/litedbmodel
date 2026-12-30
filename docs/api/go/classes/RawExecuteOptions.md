[API](../README.md) / RawExecuteOptions

# Struct: RawExecuteOptions

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

RawExecuteOptions configures [RawExecute]: Write forces the write intent (writer routing / tx
connection) for any statement.

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="write"></a> `Write` | `bool` |  | [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go) |
| <a id="db"></a> `DB` | `string` | DB names the connection the statement runs on; "" ⇒ the default. | [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go) |

