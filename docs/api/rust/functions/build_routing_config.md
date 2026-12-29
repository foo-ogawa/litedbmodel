[API](../README.md) / build\_routing\_config

# Function: build\_routing\_config()

```rust
pub fn build_routing_config(setups: Vec<ConnectionSetup<'_>>) -> Result<RoutingHandle, crate::errors::SqlFailure>
```

Defined in: [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs)

The C3 `setConfig`: build a [`RoutingConfig`] (the registry) from one or more
[`ConnectionSetup`]s, CONSTRUCTING each pool via its [`PoolFactory`] with the RESOLVED config — so
`min_pool`/`max_pool`/`keep_alive` are applied AT CONSTRUCTION (the config is the SOLE source of the
cap): the query timeout, the search path and the charset travel in each connection's own startup.
Mirrors the TS `buildRoutingConfig`.

The setup named `default` (or the first unnamed) is the default connection. Returns a
[`RoutingHandle`] owning the routing + all pools (`close()` drops them).

## Parameters

| Parameter | Type |
| ------ | ------ |
| `setups` | `Vec<`[`ConnectionSetup`](../classes/ConnectionSetup.md)`<'_>>` |

## Returns

`Result<`[`RoutingHandle`](../classes/RoutingHandle.md)`, crate::errors::`[`SqlFailure`](../classes/SqlFailure.md)`>`

