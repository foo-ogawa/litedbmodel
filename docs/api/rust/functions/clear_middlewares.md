[API](../README.md) / clear\_middlewares

# Function: clear\_middlewares()

```rust
pub fn clear_middlewares()
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

Take off every middleware registered outside a scope. A scope that is open keeps the ones it started with until it ends.
One middleware is taken off by [`remove_middleware`].

