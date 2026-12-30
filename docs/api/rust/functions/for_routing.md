[API](../README.md) / for\_routing

# Function: for\_routing()

```rust
pub fn for_routing(routing: &crate::connection_routing::RoutingConfig) -> Result<ExecutionContext<'_, '_>, crate::errors::SqlFailure>
```

Defined in: [src/exec_context.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/exec_context.rs)

**Phase C (#88) routed ctx.** Wrap a [`RoutingConfig`] (the registry) in an
[`ExecutionContext`]: `connection_for`'s steps 2-4 (named-DB → reader/writer split → writer scope)
select the pool via [`resolve_pool`]. The shared EMPTY middleware chain, no pinned tx connection.
The rust analogue of building a TS `PooledAsyncContext` from a `RoutingConfig`.

A routing built from ONE driver (reader === writer — via
[`RoutingConfig::single`](crate::connection_routing::RoutingConfig::single) /
[`ConnectionRegistry::single_default`](crate::connection_routing::ConnectionRegistry::single_default))
routes every intent to that one driver ⇒ byte-identical to the base [`for_driver`] path.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `routing` | `&crate::connection_routing::`[`RoutingConfig`](../classes/RoutingConfig.md) |

## Returns

`Result<`[`ExecutionContext`](../classes/ExecutionContext.md)`<'_, '_>, crate::errors::`[`SqlFailure`](../classes/SqlFailure.md)`>`

