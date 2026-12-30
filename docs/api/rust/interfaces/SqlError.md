[API](../README.md) / SqlError

# Trait: SqlError

Defined in: [src/errors.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/errors.rs)

A failure that is a [`SqlFailure`], or was caused by one: what [`crate::is_connection_error`] reads.

## Methods

### sql\_failure()

```rust
fn sql_failure(&self) -> Option<&SqlFailure>
```

Defined in: [src/errors.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/errors.rs)

#### Returns

`Option<&`[`SqlFailure`](../classes/SqlFailure.md)`>`

