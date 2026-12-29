[API](../README.md) / middleware.Middleware

# Struct: middleware.Middleware

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

The entry point of a batch or a worker (the TypeScript `Middleware.run`): the work inside `run` is
one request scope with its own middleware registry. The generated functions and
[`crate::db_model::DBModel`] called inside use one connection per pool, and the connections go back
when `run` returns.

SQL outside a scope fails (`sql_outside_scope`), and a nested scope joins the outer one. A transaction
runs on the writer connection of its database and keeps it after COMMIT; once a database's writer was
used (a transaction, a write, a writer-scope read), the rest of the scope reads it from the writer. SQL on
one connection runs one statement at a time.

This is the module's `Middleware`; the crate root's `Middleware` is the seam's hook trait.

## Methods

### run()

```rust
pub fn run<R>(f: impl FnOnce() -> R) -> R
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

Run `f` as one request scope ([`with_middleware_scope`]).

#### Type Parameters

| Type Parameter |
| ------ |
| `R` |

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `f` | `impl FnOnce() -> R` |

#### Returns

`R`

