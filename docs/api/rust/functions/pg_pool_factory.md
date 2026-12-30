[API](../README.md) / pg\_pool\_factory

# Function: pg\_pool\_factory()

```rust
pub fn pg_pool_factory() -> impl Fn(&ResolvedConnectionConfig, PoolRole) -> Result<BuiltPool, crate::errors::SqlFailure>
```

Defined in: [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs)

A [`PoolFactory`] for the live PostgreSQL driver (Phase C / #88): constructs a [`PostgresDriver`]
from a [`ResolvedConnectionConfig`] via `connect_with_config`, applying the pool SIZING (`max_pool`)
and keepAlive AT CONSTRUCTION — the config is the sole cap source. `role` is accepted for the
reader/writer replica split (the caller may vary host per role via the config it passes); behind
the `livedb` feature (needs the live driver crates).

## Returns

`impl Fn(&`[`ResolvedConnectionConfig`](../classes/ResolvedConnectionConfig.md)`,`[`PoolRole`](../README.md#poolrole)`) -> Result<`[`BuiltPool`](../classes/BuiltPool.md)`, crate::errors::`[`SqlFailure`](../classes/SqlFailure.md)`>`

