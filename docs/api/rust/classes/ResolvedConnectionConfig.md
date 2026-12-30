[API](../README.md) / ResolvedConnectionConfig

# Struct: ResolvedConnectionConfig

Defined in: [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs)

The resolved (defaults-applied) config the pool builder consumes — no `None` holes on the knobs.
Mirrors the TS [`ResolvedConnectionConfig`].

## Implements

- `Debug`
- `Clone`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="driver"></a> `driver` | [`ConfigDialect`](../README.md#configdialect) |  | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="host"></a> `host` | `Option<String>` |  | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="port"></a> `port` | `Option<u16>` |  | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="database"></a> `database` | `Option<String>` |  | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="user"></a> `user` | `Option<String>` |  | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="password"></a> `password` | `Option<String>` |  | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="query_timeout"></a> `query_timeout` | `u64` |  | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="keep_alive"></a> `keep_alive` | `bool` |  | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="keep_alive_initial_delay_millis"></a> `keep_alive_initial_delay_millis` | `u64` |  | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="min_pool"></a> `min_pool` | `u32` |  | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="max_pool"></a> `max_pool` | `u32` |  | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="connect_timeout_millis"></a> `connect_timeout_millis` | `u64` |  | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="idle_timeout_millis"></a> `idle_timeout_millis` | `u64` |  | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="search_path"></a> `search_path` | `Option<String>` |  | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="charset"></a> `charset` | `Option<String>` |  | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="mysql"></a> `mysql` | `Option<`[`MysqlOptions`](../classes/MysqlOptions.md)`>` |  | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="postgres"></a> `postgres` | `Option<`[`PostgresOptions`](../classes/PostgresOptions.md)`>` |  | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |

