[API](../README.md) / LogEntry

# Struct: LogEntry

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

One logged statement: the SQL, its params, and the wall-clock ms `next` took (v1 Logger parity).

## Implements

- `Debug`
- `Clone`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="sql"></a> `sql` | `String` |  | [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs) |
| <a id="params"></a> `params` | `Vec<crate::value::`[`Value`](../README.md#value)`>` |  | [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs) |
| <a id="duration_ms"></a> `duration_ms` | `u128` | Wall-clock milliseconds the wrapped `next` (chain remainder + connection execute) took. | [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs) |

