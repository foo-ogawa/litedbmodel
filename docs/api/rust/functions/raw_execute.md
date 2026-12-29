[API](../README.md) / raw\_execute

# Function: raw\_execute()

```rust
pub fn raw_execute(ctx: &crate::seam::ExecutionContext<'_, '_>, sql: &str, params: &[crate::value::Value], write: bool) -> Result<RawResult, crate::errors::SqlFailure>
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

Raw **synchronous** `execute(sql, params)` THROUGH the seam (design §4 D3): a registered SQL hook
intercepts it, connection routing resolves the connection, and an ambient transaction (if the ctx
is tx-scoped) applies — because it is the SAME [`crate::seam::execute`] / `run` seam the
ORM uses, not a direct driver call. A row-returning statement runs `execute`; a non-returning one
runs `run`. A row-returning statement takes the write intent (writer routing / tx connection) unless
it is certainly read-only ([`is_read_only_statement`]: `INSERT … RETURNING` and `SELECT … FOR UPDATE`
go to the writer); `write` forces the write intent. Mirrors the TS `rawExecute`.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `ctx` | `&crate::seam::`[`ExecutionContext`](../classes/ExecutionContext.md)`<'_, '_>` |
| `sql` | `&str` |
| `params` | `&[crate::value::`[`Value`](../README.md#value)`]` |
| `write` | `bool` |

## Returns

`Result<`[`RawResult`](../classes/RawResult.md)`, crate::errors::`[`SqlFailure`](../classes/SqlFailure.md)`>`

