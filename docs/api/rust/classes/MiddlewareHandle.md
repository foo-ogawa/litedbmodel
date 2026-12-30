[API](../README.md) / MiddlewareHandle

# Struct: MiddlewareHandle\<S\>

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

A registration handle returned by [`create_middleware`]: `state()` reads the CURRENT execution
scope's state instance (a fresh per-scope copy, the rust `getCurrentContext()`), and `token`
keys it in the scope-local state map. The underlying [`SqlHook`] + state factory are captured as
`Arc`s so [`use_middleware`] can append the descriptor to the scope. Mirrors the TS
`MiddlewareHandle`. `S` is the concrete state type for the typed `state()` downcast.

## Type Parameters

| Type Parameter |
| ------ |
| `S` |

## Methods

### state()

```rust
pub fn state(&self) -> Option<std::sync::Arc<S>>
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

The CURRENT execution scope's state instance for this handle (fresh per scope; the rust
`getCurrentContext()`). Downcast to `S`. `None` if the handle carries no state, or the handle
is not registered in the current scope (so no state was ever built). Returns an `Arc<S>` that
SHARES the scope's state allocation (so a hook body's mutations are visible here) — via
`Arc::downcast` on the type-erased `Arc<dyn StateAny>` the scope stores.

#### Returns

`Option<std::sync::Arc<S>>`

***

### reset\_state()

```rust
pub fn reset_state(&self)
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

Reset the current scope's state to a fresh copy (testing convenience — the TS `resetState`).

