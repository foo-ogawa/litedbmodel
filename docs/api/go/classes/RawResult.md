[API](../README.md) / RawResult

# Struct: RawResult

Defined in: [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go)

RawResult is the raw-statement result: a row list (for a row-returning statement) plus the
affected-rows count (mirrors v1 ExecuteResult {rows, rowCount}). A non-row statement returns rows: [].

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="rows"></a> `Rows` | `[]map[string]any` |  | [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go) |
| <a id="rowcount"></a> `RowCount` | `int64` |  | [middleware.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/middleware.go) |

