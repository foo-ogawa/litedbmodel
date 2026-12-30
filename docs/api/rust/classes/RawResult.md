[API](../README.md) / RawResult

# Struct: RawResult

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

The raw-statement result: a row list (for a row-returning statement) plus the affected-rows count
(mirrors v1 `ExecuteResult { rows, rowCount }`). A non-row statement resolves `rows: []`. Mirrors
the TS `RawResult`.

## Implements

- `Clone`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="rows"></a> `rows` | `Vec<crate::value::`[`Row`](../classes/Row.md)`>` |  | [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs) |
| <a id="row_count"></a> `row_count` | `Option<i64>` |  | [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs) |

