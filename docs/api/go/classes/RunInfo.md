[API](../README.md) / RunInfo

# Struct: RunInfo

Defined in: [exec_context.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/exec_context.go)

RunInfo is a non-returning write summary (INSERT/UPDATE/DELETE affected + last insert id), the
analogue of better-sqlite3's `{changes, lastInsertRowid}`.

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="changes"></a> `Changes` | `int64` |  | [exec_context.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/exec_context.go) |
| <a id="lastinsertrowid"></a> `LastInsertRowid` | `int64` |  | [exec_context.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/exec_context.go) |

