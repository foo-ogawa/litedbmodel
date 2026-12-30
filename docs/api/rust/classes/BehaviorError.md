[API](../README.md) / BehaviorError

# Struct: BehaviorError

Defined in: [src/wire.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/wire.rs)

## Implements

- [`SqlError`](../interfaces/SqlError.md)
- `Debug`
- `Clone`
- `Display`
- [`Error`](../README.md#error)

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="code"></a> `code` | `String` |  | [src/wire.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/wire.rs) |
| <a id="message"></a> `message` | `String` |  | [src/wire.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/wire.rs) |
| <a id="detail"></a> `detail` | `Option<Box<`[`ErrorDetail`](../classes/ErrorDetail.md)`>>` |  | [src/wire.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/wire.rs) |
| <a id="cause"></a> `cause` | `Option<std::sync::Arc<dyn std::error::`[`Error`](../README.md#error)`+ Send + Sync + 'static>>` |  | [src/wire.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/wire.rs) |

## Methods

### with\_detail()

```rust
pub fn with_detail(code: impl Into<String>, message: impl Into<String>, detail: crate::wire::ErrorDetail) -> Self
```

Defined in: [src/errors.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/errors.rs)

The same failure carrying the leaf's structured Error Value.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `code` | `impl Into<String>` |
| `message` | `impl Into<String>` |
| `detail` | `crate::wire::`[`ErrorDetail`](../classes/ErrorDetail.md) |

#### Returns

`Self`

***

### new()

```rust
pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self
```

Defined in: [src/wire.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/wire.rs)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `code` | `impl Into<String>` |
| `message` | `impl Into<String>` |

#### Returns

`Self`

***

### op\_failed()

```rust
pub fn op_failed(self) -> Self
```

Defined in: [src/wire.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/wire.rs)

#### Returns

`Self`

***

### missing()

```rust
pub fn missing(model: &str, field: &str, expected: &str) -> Self
```

Defined in: [src/wire.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/wire.rs)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `model` | `&str` |
| `field` | `&str` |
| `expected` | `&str` |

#### Returns

`Self`

***

### code()

```rust
pub fn code(&self) -> &str
```

Defined in: [src/wire.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/wire.rs)

#### Returns

`&str`

