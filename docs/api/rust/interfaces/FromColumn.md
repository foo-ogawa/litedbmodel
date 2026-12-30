[API](../README.md) / FromColumn

# Trait: FromColumn

Defined in: [src/value.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/value.rs)

A type [`Row::get`] reads a column as.

## Extends

- `Sized`

## Methods

### from\_column()

```rust
fn from_column(value: Value) -> Option<Self>
```

Defined in: [src/value.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/value.rs)

`None` when the value is not one of this type.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `value` | [`Value`](../README.md#value) |

#### Returns

`Option<Self>`

