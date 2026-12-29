[API](../README.md) / with\_middleware\_scope\_opts

# Function: with\_middleware\_scope\_opts()

```rust
pub fn with_middleware_scope_opts<R>(inherit: bool, f: impl FnOnce() -> R) -> R
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

[`with_middleware_scope`]; with `inherit = false` the scope starts without the middlewares registered outside it, and has
those registered inside it. The logger of [`crate::DBModel::set_config`] stays.

## Type Parameters

| Type Parameter |
| ------ |
| `R` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `inherit` | `bool` |
| `f` | `impl FnOnce() -> R` |

## Returns

`R`

