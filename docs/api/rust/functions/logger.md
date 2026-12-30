[API](../README.md) / logger

# Function: logger()

```rust
pub fn logger() -> MiddlewareHandle<LoggerState>
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

The standard **Logger middleware** (design §4, v1 `Logger` parity): a SQL-level hook that records
the SQL, its params, and the wall-clock ms each statement takes. Every statement through the seam —
read, write, tx-control, relation-batch — is logged (it is an `execute`-level hook). Register with
[`use_middleware`]. Timing brackets the `next` call, so it measures the connection execute (chain
remainder included), NOT just the record. The per-scope log lives on the handle's `state()`
(concurrent scopes each collect their OWN entries — the isolation guarantee). Outside a
[`with_middleware_scope`] no entry is kept. Mirrors the TS `Logger`.

## Returns

[`MiddlewareHandle`](../classes/MiddlewareHandle.md)`<`[`LoggerState`](../classes/LoggerState.md)`>`

