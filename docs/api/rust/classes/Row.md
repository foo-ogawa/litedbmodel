[API](../README.md) / Row

# Struct: Row

Defined in: [src/value.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/value.rs)

One row, as [`crate::raw_query`] returns it and a middleware receives it.

## Implements

- `Debug`
- `Clone`
- `StructuralPartialEq`
- `PartialEq`

## Methods

### new()

```rust
pub fn new<K: Into<String>>(columns: impl IntoIterator<Item = (K, Value)>) -> Self
```

Defined in: [src/value.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/value.rs)

A row of these columns: the one a middleware returns in place of the statement's own.

#### Type Parameters

| Type Parameter |
| ------ |
| `K` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `columns` | `impl IntoIterator<Item = (K,`[`Value`](../README.md#value)`)>` |

#### Returns

`Self`

***

### get()

```rust
pub fn get<T: FromColumn>(&self, column: &str) -> Result<T, SqlFailure>
```

Defined in: [src/value.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/value.rs)

The value of a column. Fails when the row has no such column, or its value is not a `T`. Of two columns of one
name it is the later one's.

#### Type Parameters

| Type Parameter |
| ------ |
| `T` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `column` | `&str` |

#### Returns

`Result<T,`[`SqlFailure`](../classes/SqlFailure.md)`>`

