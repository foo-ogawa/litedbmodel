[API](../README.md) / remove\_middleware

# Function: remove\_middleware()

```rust
pub fn remove_middleware<S: std::any::Any + Send + Sync>(mw: &MiddlewareHandle<S>) -> bool
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

Take off `mw`, which [`use_middleware`] registered in this scope (or, outside one, in the process). `false` when it is not
registered here.

## Type Parameters

| Type Parameter |
| ------ |
| `S` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `mw` | `&`[`MiddlewareHandle`](../classes/MiddlewareHandle.md)`<S>` |

## Returns

`bool`

