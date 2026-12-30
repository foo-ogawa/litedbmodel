[API](../README.md) / ErrorDetail

# Struct: ErrorDetail

Defined in: [src/wire.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/wire.rs)

## Implements

- `Clone`
- `Debug`
- `Default`
- `Eq`
- `StructuralPartialEq`
- `PartialEq`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="kind"></a> `kind` | `Option<ErrorKind>` |  | [src/wire.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/wire.rs) |
| <a id="model"></a> `model` | `Option<String>` |  | [src/wire.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/wire.rs) |
| <a id="field"></a> `field` | `Option<String>` |  | [src/wire.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/wire.rs) |
| <a id="expected_type"></a> `expected_type` | `Option<String>` |  | [src/wire.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/wire.rs) |
| <a id="actual_wire_type"></a> `actual_wire_type` | `Option<String>` |  | [src/wire.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/wire.rs) |
| <a id="raw_value"></a> `raw_value` | `Option<String>` |  | [src/wire.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/wire.rs) |
| <a id="context"></a> `context` | `std::collections::BTreeMap<String, String>` |  | [src/wire.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/wire.rs) |

