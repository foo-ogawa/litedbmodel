[API](../README.md) / LogEntry

# Struct: LogEntry

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

LogEntry is one logged statement: the SQL, its params, and the wall-clock duration `next` took
(v1 Logger parity).

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="sql"></a> `SQL` | `string` |  | [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go) |
| <a id="params"></a> `Params` | `[]any` |  | [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go) |
| <a id="duration"></a> `Duration` | `time.Duration` |  | [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go) |

