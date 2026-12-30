[API](../README.md) / with\_connection

# Function: with\_connection()

```rust
pub fn with_connection<R>(connection: &dyn UserConnection, f: impl FnOnce() -> R) -> R
```

Defined in: [src/user_connection.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/user_connection.rs)

Run `f` with its calls, and its transactions, on `connection`, which the application opened: it is not closed, and its
settings are not changed. The call is a connection scope of its own.

## Type Parameters

| Type Parameter |
| ------ |
| `R` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `connection` | `&dyn`[`UserConnection`](../interfaces/UserConnection.md) |
| `f` | `impl FnOnce() -> R` |

## Returns

`R`

