[API](../README.md) / create\_middleware

# Function: create\_middleware()

```rust
pub fn create_middleware<S, H, FS>(hook: Option<H>, fresh_state: Option<FS>) -> MiddlewareHandle<S> where S: std::any::Any + Send + Sync, H: SqlHook + 'static, FS: Fn() -> S + Send + Sync + 'static
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

Build a [`MiddlewareHandle`] from a SQL hook + an optional per-scope state factory (the rust
analogue of the TS `createMiddleware`). Each scope that registers this handle lazily builds its
OWN state via `fresh_state` (isolated across concurrent scopes). `state = None` ⇒ a stateless
middleware. Register with [`use_middleware`].

The hook sees every statement: `next` runs it and returns [`crate::SeamResult::Rows`] for a read and
[`crate::SeamResult::Run`] for a write. A row is a [`crate::Row`] (`row.get::<i64>("id")?`); to return
other rows in place of the statement's own, make them with `Row::new`.

## Type Parameters

| Type Parameter |
| ------ |
| `S` |
| `H` |
| `FS` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `hook` | `Option<H>` |
| `fresh_state` | `Option<FS>` |

## Returns

[`MiddlewareHandle`](../classes/MiddlewareHandle.md)`<S>`

