[API](../README.md) / SqlHook

# Trait: SqlHook

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

A SQL-level `execute` hook (design §4 level 1): `(sql, params, next) -> SeamResult`. A middleware
may observe, rewrite (pass different `sql`/`params` to `next`), time (bracket the `next` call), or
short-circuit (return WITHOUT calling `next`). This is the trait the [`Registry`] folds around the
seam terminal in [`crate::seam::execute`] / `run`. Mirrors the TS `SqlHook`.

## Extends

- `Send`
- `Sync`

## Methods

### wrap()

```rust
fn wrap(&self, sql: &str, params: &[Value], next: &SqlNext<'_>) -> Result<SeamResult, SqlFailure>
```

Defined in: [src/middleware.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/middleware.rs)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `sql` | `&str` |
| `params` | `&[`[`Value`](../README.md#value)`]` |
| `next` | `&`[`SqlNext`](../README.md#sqlnext)`<'_>` |

#### Returns

`Result<`[`SeamResult`](../README.md#seamresult)`,`[`SqlFailure`](../classes/SqlFailure.md)`>`

