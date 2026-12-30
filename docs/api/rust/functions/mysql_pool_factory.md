[API](../README.md) / mysql\_pool\_factory

# Function: mysql\_pool\_factory()

```rust
pub fn mysql_pool_factory() -> impl Fn(&ResolvedConnectionConfig, PoolRole) -> Result<BuiltPool, crate::errors::SqlFailure>
```

Defined in: [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs)

A [`PoolFactory`] for the live MySQL driver (Phase C / #88): constructs a [`MysqlDriver`] from a
[`ResolvedConnectionConfig`] via `connect_with_config`, applying the pool SIZING (`max_pool` /
`min_pool`) AT CONSTRUCTION. Behind the `livedb` feature.

## Returns

`impl Fn(&`[`ResolvedConnectionConfig`](../classes/ResolvedConnectionConfig.md)`,`[`PoolRole`](../README.md#poolrole)`) -> Result<`[`BuiltPool`](../classes/BuiltPool.md)`, crate::errors::`[`SqlFailure`](../classes/SqlFailure.md)`>`

