[API](../README.md) / PoolStatus

# Struct: PoolStatus

Defined in: [src/driver.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/driver.rs)

The connections of a pool ([`DBModel::pool_status`](crate::DBModel::pool_status)).

## Implements

- `Debug`
- `Clone`
- `Copy`
- `StructuralPartialEq`
- `PartialEq`
- `Eq`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="open"></a> `open` | `usize` | The connections that are open. | [src/driver.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/driver.rs) |
| <a id="idle"></a> `idle` | `usize` | Those of them no one uses. | [src/driver.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/driver.rs) |

