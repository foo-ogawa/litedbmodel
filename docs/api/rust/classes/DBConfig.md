[API](../README.md) / DBConfig

# Struct: DBConfig

Defined in: [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs)

One database connection's settings (the TypeScript `DBConfig`).

## Implements

- `Debug`
- `Clone`
- `Default`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="driver"></a> `driver` | `Option<crate::connection_routing::`[`ConfigDialect`](../README.md#configdialect)`>` | `Postgres` (default) or `Mysql`. | [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs) |
| <a id="host"></a> `host` | `Option<String>` |  | [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs) |
| <a id="port"></a> `port` | `Option<u16>` |  | [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs) |
| <a id="database"></a> `database` | `String` |  | [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs) |
| <a id="user"></a> `user` | `Option<String>` |  | [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs) |
| <a id="password"></a> `password` | `Option<String>` |  | [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs) |
| <a id="max"></a> `max` | `Option<u32>` | Maximum pool size. | [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs) |
| <a id="timeout"></a> `timeout` | `Option<u64>` | Seconds allowed for getting a connection (default 30): the one bound on both opening a connection and waiting for a free one. | [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs) |
| <a id="idle_timeout_millis"></a> `idle_timeout_millis` | `Option<u64>` | Milliseconds an unused pooled connection stays open (default 10000). | [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs) |
| <a id="query_timeout"></a> `query_timeout` | `Option<u64>` | Query timeout in seconds. | [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs) |
| <a id="keep_alive"></a> `keep_alive` | `Option<bool>` |  | [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs) |
| <a id="keep_alive_initial_delay_millis"></a> `keep_alive_initial_delay_millis` | `Option<u64>` |  | [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs) |
| <a id="mysql"></a> `mysql` | `Option<crate::connection_routing::`[`MysqlOptions`](../classes/MysqlOptions.md)`>` | TLS and public key settings of a MySQL connection. | [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs) |
| <a id="postgres"></a> `postgres` | `Option<crate::connection_routing::`[`PostgresOptions`](../classes/PostgresOptions.md)`>` | TLS settings of a PostgreSQL connection. On another database, `postgres.ssl` fails `set_config`. | [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs) |
| <a id="min_pool"></a> `min_pool` | `Option<u32>` | Connections kept open at least (MySQL; the PostgreSQL pool has no such floor). | [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs) |
| <a id="search_path"></a> `search_path` | `Option<String>` | PostgreSQL `search_path` of every connection (ignored by the other drivers). | [src/db_model.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/db_model.rs) |

