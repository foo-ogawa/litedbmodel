[API](../README.md) / use\_middleware

# Function: use\_middleware()

```rust
pub fn use_middleware<S: std::any::Any + Send + Sync>(mw: &MiddlewareHandle<S>)
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

Register `mw`'s descriptor on the CURRENT scope's registry (the thread-local per-scope one inside
[`with_middleware_scope`], else the process-global default). Mirrors the TS `use`.

## Type Parameters

| Type Parameter |
| ------ |
| `S` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `mw` | `&`[`MiddlewareHandle`](../classes/MiddlewareHandle.md)`<S>` |

