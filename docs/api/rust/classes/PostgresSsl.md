[API](../README.md) / PostgresSsl

# Struct: PostgresSsl

Defined in: [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs)

The TLS of a PostgreSQL connection, with the fields of [`MysqlSsl`]. `ca`, `cert` and `key` are PEM.

## Implements

- `Clone`
- `Default`
- `Debug`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="ca"></a> `ca` | `Option<Vec<u8>>` | Signs the server's certificate, and nothing else does. `None` ⇒ the system's roots. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="cert"></a> `cert` | `Option<Vec<u8>>` | The client's certificate. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="key"></a> `key` | `Option<Vec<u8>>` | The private key of `cert`. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="reject_unauthorized"></a> `reject_unauthorized` | `Option<bool>` | Checks the server's certificate. `None` ⇒ `true`. `Some(false)` checks nothing. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="verify_identity"></a> `verify_identity` | `Option<bool>` | Checks that the certificate names the configured host. `None` ⇒ `true`. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |

