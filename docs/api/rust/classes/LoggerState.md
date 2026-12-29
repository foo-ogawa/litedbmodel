[API](../README.md) / LoggerState

# Struct: LoggerState

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

The [`Logger`] middleware's per-scope state: the log history. Interior-mutable (a `Mutex`) because
the scope's state is read through a shared reference while the hook appends. Mirrors the TS
`state().entries`.

## Implements

- `Default`

## Methods

### entries()

```rust
pub fn entries(&self) -> Vec<LogEntry>
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

A snapshot of the recorded entries (the rust `getCurrentContext().getLogs()`).

#### Returns

`Vec<`[`LogEntry`](../classes/LogEntry.md)`>`

