[API](../README.md) / LiteDBModelLayer

# Struct: LiteDBModelLayer

Defined in: [src/web.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/web.rs)

The tower layer that gives every request its own scope. Add it once when building the server, and run
the request's SQL inside [`blocking`]. The scope ends when the response is done or the client goes away:
the connections go back to the pool after the SQL still running has finished. SQL that runs after the end
is not an error; it takes connections of its own, from the writer pool of a database the request wrote to.

## Implements

- `Clone`
- `Debug`
- `Default`
- `Layer<S>`

## Methods

### new()

```rust
pub fn new() -> Self
```

Defined in: [src/web.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/web.rs)

A layer whose requests wait up to the pool's default bound on getting a connection
([`crate::connection_routing::ConnectionConfig::connect_timeout_millis`]) for each other's SQL.

#### Returns

`Self`

***

### wait()

```rust
pub fn wait(self, wait: Duration) -> Self
```

Defined in: [src/web.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/web.rs)

Wait up to `wait` instead (use the `connect_timeout_millis` the pools were built with).

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `wait` | `Duration` |

#### Returns

`Self`

