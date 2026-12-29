[API](../README.md) / ConnectionSetup

# Struct: ConnectionSetup\<'f\>

Defined in: [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs)

One connection's inputs to [`build_routing_config`] (Phase C / #88 — the rust analogue of the TS
`ConnectionSetup`): its NAME (default when absent), its [`ConnectionConfig`], a [`PoolFactory`] that
`build_routing_config` CALLS with the resolved config to construct the pool(s) — so sizing/keepAlive
are applied at construction and the config is the sole cap source — and whether to build a distinct
writer pool (reader/writer replica split).

## Type Parameters

| Type Parameter |
| ------ |
| `'f` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="name"></a> `name` | `Option<String>` | The connection name (default connection when `None`). | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="config"></a> `config` | [`ConnectionConfig`](../classes/ConnectionConfig.md) | The connection config (connection params + sizing + keepAlive + session knobs). | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="pool_factory"></a> `pool_factory` | `&'f PoolFactory<'f>` | The driver pool factory (called by `build_routing_config` with the resolved config). | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="separate_writer"></a> `separate_writer` | `bool` | Build a distinct writer pool via the factory (replica split). Default false ⇒ reader === writer. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |

