[API](../README.md) / RoutingConfig

# Struct: RoutingConfig

Defined in: [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs)

The routing configuration a routed [`ExecutionContext`](crate::seam) carries to complete
its `connection_for(intent)` resolution (steps 2-4): the multi-DB [`ConnectionRegistry`]. Absent (the
base [`for_driver`](crate::seam::for_driver) ctx) ⇒ the ctx resolves straight to its single
driver — the byte-identical Phase A/B path. Mirrors the TS [`RoutingConfig`].

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="registry"></a> `registry` | `ConnectionRegistry` |  | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |

## Methods

### single()

```rust
pub fn single(pool: Arc<dyn Driver + Send + Sync>) -> Self
```

Defined in: [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs)

Build a routing config over a single driver (default-only registry, reader === writer) — the
explicit single-pool form (byte-identical routing to the base ctx). Useful for a ctx that wants the
registry surface without reader/writer separation.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `pool` | `Arc<dyn`[`Driver`](../interfaces/Driver.md)`+ Send + Sync>` |

#### Returns

`Self`

