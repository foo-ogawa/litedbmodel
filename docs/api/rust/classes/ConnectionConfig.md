[API](../README.md) / ConnectionConfig

# Struct: ConnectionConfig

Defined in: [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs)

Per-connection database config (C3) — the knobs a pool is BUILT with. Mirrors the TS
[`ConnectionConfig`] (`connection-routing.ts`) field-for-field: connection target + pool sizing +
per-statement/keepalive/session knobs. Every field is optional with a documented default (applied
by [`ConnectionConfig::resolve`]); the port MUST expose the SAME field names + defaults. This is a
DATA contract — it describes how to BUILD a pool; the actual pool construction lives in the
[`PoolFactory`] (the driver adapters), which read a [`ResolvedConnectionConfig`].

## Implements

- `Debug`
- `Clone`
- `Default`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="driver"></a> `driver` | `Option<`[`ConfigDialect`](../README.md#configdialect)`>` | Driver dialect for this connection. Default `postgres`. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="host"></a> `host` | `Option<String>` | DB host (server-based dialects). | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="port"></a> `port` | `Option<u16>` | DB port. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="database"></a> `database` | `Option<String>` | DB name (or file path for sqlite). | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="user"></a> `user` | `Option<String>` | Username. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="password"></a> `password` | `Option<String>` | Password. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="query_timeout"></a> `query_timeout` | `Option<u64>` | Per-statement timeout in MILLISECONDS, applied as a session `statement_timeout` (PG) / `max_execution_time` (MySQL) so a runaway query is aborted by the SERVER. `0`/absent ⇒ no timeout. Default 0. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="keep_alive"></a> `keep_alive` | `Option<bool>` | Enable TCP keepalive on pooled connections. Default false. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="keep_alive_initial_delay_millis"></a> `keep_alive_initial_delay_millis` | `Option<u64>` | ms before the first keepalive probe. Default 10000 (when `keep_alive`). | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="min_pool"></a> `min_pool` | `Option<u32>` | Minimum pooled connections kept warm. Default 0. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="max_pool"></a> `max_pool` | `Option<u32>` | Maximum pooled connections. Default 10. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="connect_timeout_millis"></a> `connect_timeout_millis` | `Option<u64>` | Upper bound in MILLISECONDS on getting a connection: opening a new one, and waiting for a free one when the pool is at `max_pool`. `0` ⇒ no limit. Default 30000. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="idle_timeout_millis"></a> `idle_timeout_millis` | `Option<u64>` | MILLISECONDS an unused pooled connection stays open before it is closed. Default 10000. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="search_path"></a> `search_path` | `Option<String>` | PG `search_path` set on each pooled connection at checkout (schema routing). | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="charset"></a> `charset` | `Option<String>` | MySQL connection charset / PG `client_encoding` set on each pooled connection. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="mysql"></a> `mysql` | `Option<`[`MysqlOptions`](../classes/MysqlOptions.md)`>` | TLS and public key settings of a MySQL connection. On another driver it makes `build_routing_config` fail. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="postgres"></a> `postgres` | `Option<`[`PostgresOptions`](../classes/PostgresOptions.md)`>` | TLS settings of a PostgreSQL connection. On another driver, `postgres.ssl` makes `build_routing_config` fail. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |

## Methods

### resolve()

```rust
pub fn resolve(&self) -> ResolvedConnectionConfig
```

Defined in: [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs)

Apply the C3 defaults (query_timeout=0, keep_alive=false, min_pool=0, max_pool=10,
keep_alive_initial_delay_millis=10000, connect_timeout_millis=30000, idle_timeout_millis=10000).
Mirrors the TS `resolveConnectionConfig`.

#### Returns

[`ResolvedConnectionConfig`](../classes/ResolvedConnectionConfig.md)

