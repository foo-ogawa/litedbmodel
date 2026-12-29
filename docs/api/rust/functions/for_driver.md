[API](../README.md) / for\_driver

# Function: for\_driver()

```rust
pub fn for_driver(driver: &dyn Driver) -> ExecutionContext<'_, '_>
```

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

**Backward-compat wrapper (§6).** Wrap a raw [`Driver`] in a thin [`ExecutionContext`]: the
primary = the driver, the shared EMPTY middleware chain, no pinned tx connection, a single DB.
Existing callers (conformance / livedb / bench / unit that pass a raw driver) keep working
**byte-identically** — the seam is a pure passthrough to `driver.prepare(...).all()/run()`. This is
the rust analogue of the TS `contextForDriver` (§6).

## Parameters

| Parameter | Type |
| ------ | ------ |
| `driver` | `&dyn`[`Driver`](../interfaces/Driver.md) |

## Returns

[`ExecutionContext`](../classes/ExecutionContext.md)`<'_, '_>`

