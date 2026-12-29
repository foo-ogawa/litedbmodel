[API](../README.md) / MysqlOptions

# Struct: MysqlOptions

Defined in: [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs)

The MySQL-only connection security settings (the TypeScript `DBConfig.mysql2`).

## Implements

- `Debug`
- `Clone`
- `Default`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="ssl"></a> `ssl` | `Option<`[`MysqlSsl`](../classes/MysqlSsl.md)`>` | Connect over TLS; a server without TLS fails the connection. `None` ⇒ no TLS. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="server_public_key"></a> `server_public_key` | `Option<Vec<u8>>` | The server's trusted RSA public key (PEM). The MySQL driver (sqlx) cannot be given one, so setting it fails the pool. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="allow_public_key_retrieval"></a> `allow_public_key_retrieval` | `Option<bool>` | Lets the driver ask the server for its public key on a connection without TLS. sqlx does so whenever it needs the key and cannot be told not to: `None` and `Some(true)` are that, and `Some(false)` fails the pool unless `ssl` keeps it from asking. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |

