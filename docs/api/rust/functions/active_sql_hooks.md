[API](../README.md) / active\_sql\_hooks

# Function: active\_sql\_hooks()

```rust
pub fn active_sql_hooks() -> Vec<std::sync::Arc<dyn SqlHook>>
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

The ambient (current-scope) SQL hooks, in registration order (index 0 = outermost). The seam
([`crate::seam::execute`] / `run`) folds these around its connection-resolve terminal — the
rust analogue of the TS `activeSqlMiddlewares()` the ctx factories give their `MiddlewareChain`.
Empty ⇒ the seam is a byte-identical passthrough (no per-statement overhead). Resolved at EACH
seam call, so registration after ctx construction + per-scope registries are both honored.

## Returns

`Vec<std::sync::Arc<dyn`[`SqlHook`](../interfaces/SqlHook.md)`>>`

