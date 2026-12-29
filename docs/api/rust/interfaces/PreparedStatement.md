[API](../README.md) / PreparedStatement

# Trait: PreparedStatement

Defined in: [src/driver.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/driver.rs)

A prepared statement: `all` returns the row list (SELECT/RETURNING) as raw [`WireValue`] rows;
`run` a write summary. The read result is materialized DIRECTLY into the BC-owned wire model — one
pass, no bc [`Value`] detour — so the leaf transport ([`crate::leaves::execute_sql`]) returns the
driver's rows verbatim (no second per-cell conversion). Params stay bc [`Value`] (the bind values).

## Methods

### all()

```rust
fn all(&mut self, params: &[Value]) -> Result<Vec<WireValue>, SqlFailure>
```

Defined in: [src/driver.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/driver.rs)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `params` | `&[`[`Value`](../README.md#value)`]` |

#### Returns

`Result<Vec<WireValue>,`[`SqlFailure`](../classes/SqlFailure.md)`>`

***

### all\_read()

```rust
fn all_read(&mut self, params: &[Value], read: Option<&ReadSpec>) -> Result<Vec<WireValue>, SqlFailure>
```

Defined in: [src/driver.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/driver.rs)

[`Self::all`] read as [`ReadSpec`] says ([`crate::seam::StatementIntent::read`]): the drivers of this crate read
it; this default reads the statement as [`Self::all`] does.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `params` | `&[`[`Value`](../README.md#value)`]` |
| `read` | `Option<&ReadSpec>` |

#### Returns

`Result<Vec<WireValue>,`[`SqlFailure`](../classes/SqlFailure.md)`>`

***

### run()

```rust
fn run(&mut self, params: &[Value]) -> Result<RunInfo, SqlFailure>
```

Defined in: [src/driver.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/driver.rs)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `params` | `&[`[`Value`](../README.md#value)`]` |

#### Returns

`Result<`[`RunInfo`](../classes/RunInfo.md)`,`[`SqlFailure`](../classes/SqlFailure.md)`>`

