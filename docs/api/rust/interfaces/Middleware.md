[API](../README.md) / Middleware

# Trait: Middleware\<T\>

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

One middleware: wrap a statement, delegating to `next` (Phase D supplies the registration API).
Generic over the seam result `T` (rows or a run summary) via the two concrete aliases below so ONE
registration shape serves both the read and write seams.

## Extends

- `Send`
- `Sync`

## Type Parameters

| Type Parameter |
| ------ |
| `T` |

## Methods

### wrap()

```rust
fn wrap(&self, sql: &str, params: &[Value], next: &SeamNext<'_, T>) -> Result<T, SqlFailure>
```

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `sql` | `&str` |
| `params` | `&[`[`Value`](../README.md#value)`]` |
| `next` | `&`[`SeamNext`](../README.md#seamnext)`<'_, T>` |

#### Returns

`Result<T,`[`SqlFailure`](../classes/SqlFailure.md)`>`

