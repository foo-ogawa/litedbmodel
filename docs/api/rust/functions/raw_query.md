[API](../README.md) / raw\_query

# Function: raw\_query()

```rust
pub fn raw_query(ctx: &crate::seam::ExecutionContext<'_, '_>, sql: &str, params: &[crate::value::Value]) -> Result<Vec<crate::value::Row>, crate::errors::SqlFailure>
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

[`raw_execute`] for a statement whose rows are all it returns, run inside the
[`MethodKind::Query`] hooks.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `&crate::seam::`[`ExecutionContext`](../classes/ExecutionContext.md)`<'_, '_>` |
| `sql` | `&str` |
| `params` | `&[crate::value::`[`Value`](../README.md#value)`]` |

## Returns

`Result<Vec<crate::value::`[`Row`](../classes/Row.md)`>, crate::errors::`[`SqlFailure`](../classes/SqlFailure.md)`>`

