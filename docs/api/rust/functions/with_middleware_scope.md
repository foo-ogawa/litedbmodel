[API](../README.md) / with\_middleware\_scope

# Function: with\_middleware\_scope()

```rust
pub fn with_middleware_scope<R>(f: impl FnOnce() -> R) -> R
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

Run `fn` with an ISOLATED middleware registry (concurrent-scope isolation, design §4). The scope
seeds a COPY of the currently-visible registry's STACK (so app-wide registrations remain in
effect) but a FRESH EMPTY state map (per-scope state never bleeds — the M5 isolation). Any
`use`/`register` inside `f` mutates ONLY this scope; two threads each in a `with_middleware_scope`
body have DISTINCT registries. `inherit = false` seeds an EMPTY stack instead. Mirrors the TS
`withMiddlewareScope`. This is the rust `task_local!`-scoped run.

## Type Parameters

| Type Parameter |
| ------ |
| `R` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `f` | `impl FnOnce() -> R` |

## Returns

`R`

