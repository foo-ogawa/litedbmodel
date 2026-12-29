[API](../README.md) / with\_ambient\_context

# Function: with\_ambient\_context()

```rust
pub fn with_ambient_context<R>(ctx: &crate::seam::ExecutionContext<'_, '_>, f: impl FnOnce() -> R) -> R
```

Defined in: [src/leaves.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/leaves.rs)

Run `f` with `ctx` installed as the thread's ambient [`ExecutionContext`] (the covered runner's
`execute_sql` transport resolves it). The previous ambient is restored on return / unwind, so
scopes nest. The call is also the request's connection scope: per pool, the first SQL takes one
connection and every later SQL of the call runs on it; a transaction runs on (and COMMITs on, without
returning it) the writer connection of its database, and once a database's writer was used (a
transaction, a writer-scope read, a write) its later reads run on that writer too, to the end of the
scope; the next scope starts on the reader. A nested call
joins the outer scope; the outermost end returns every connection to its pool. SQL outside any
scope is an error ([`crate::tx_options::sql_outside_scope_error`]); a ctx that holds its driver only by borrow
([`seam::for_driver`]) keeps no connection for a scope another call decided. The consumer brackets each covered-op call with this (the context argument the
op-agnostic leaves no longer take explicitly) — and because it is the CONTEXT that is installed, a
routed one ([`seam::for_routing`]) carries its reader/writer split, named-DB registry and
writer scope all the way into the leaf's `connection_for` resolution.

## Type Parameters

| Type Parameter |
| ------ |
| `R` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `&crate::seam::`[`ExecutionContext`](../classes/ExecutionContext.md)`<'_, '_>` |
| `f` | `impl FnOnce() -> R` |

## Returns

`R`

