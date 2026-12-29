[API](../README.md) / BuiltPool

# Struct: BuiltPool

Defined in: [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs)

A built pool: the [`Driver`] (owning its internal connection pool) as an `Arc` (shared reader ===
writer, or a distinct writer), plus the SIZING config it was built with (so the caller can wrap it
for its settings). Mirrors the TS
factory return `{ pool, close }` — in rust the "close" is dropping the `Arc` (a live driver's pool
closes on drop), so a separate closer is not returned; [`RoutingHandle::close`] drops all drivers.

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="pool"></a> `pool` | `std::sync::Arc<dyn`[`Driver`](../interfaces/Driver.md)`+ Send + Sync>` | The constructed driver (its pool sized/keepAlive-applied AT CONSTRUCTION — the sole cap source). | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |

