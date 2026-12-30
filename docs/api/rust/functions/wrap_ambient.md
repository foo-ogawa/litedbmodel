[API](../README.md) / wrap\_ambient

# Function: wrap\_ambient()

```rust
pub fn wrap_ambient(sql: &str, params: &[crate::value::Value], terminal: &SqlNext<'_>) -> Result<crate::seam::SeamResult, crate::errors::SqlFailure>
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

Fold the ambient registry's SQL hooks around `terminal` (the connection-resolve + execute the seam
supplies), outermost-first (index 0 = OUTERMOST), then invoke it. Empty ⇒ `terminal(sql, params)`
verbatim (byte-identical passthrough). This is the ONE place the seam invokes the Phase D
middleware; [`crate::seam`]'s `execute`/`run` call it. Mirrors the TS `MiddlewareChain.wrap`
fold: walk the stack LAST→FIRST building `next`, so index 0 ends up outermost.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `sql` | `&str` |
| `params` | `&[crate::value::`[`Value`](../README.md#value)`]` |
| `terminal` | `&`[`SqlNext`](../README.md#sqlnext)`<'_>` |

## Returns

`Result<crate::seam::`[`SeamResult`](../README.md#seamresult)`, crate::errors::`[`SqlFailure`](../classes/SqlFailure.md)`>`

