[API](../README.md) / blocking

# Function: blocking()

```rust
pub async fn blocking<R, F>(f: F) -> Result<R, Error> where R: Send + 'static, F: FnOnce() -> R + Send + 'static
```

Defined in: [src/web.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/web.rs)

Run `f` (synchronous litedbmodel calls) on a blocking thread as part of the current request: its SQL
uses the request's connection of each pool, in order with the request's other calls (a call that
finds them in use waits for it). Outside a request (no [`LiteDBModelLayer`]) it runs plain, and
its SQL needs a scope of its own (`Middleware::run`).

## Type Parameters

| Type Parameter |
| ------ |
| `R` |
| `F` |

## Parameters

| Parameter | Type |
| ------ | ------ |
| `f` | `F` |

## Returns

`Result<R,`[`Error`](../README.md#error)`>`

