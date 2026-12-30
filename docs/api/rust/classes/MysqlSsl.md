[API](../README.md) / MysqlSsl

# Struct: MysqlSsl

Defined in: [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs)

The TLS of a MySQL connection (the TypeScript `mysql2.ssl`). `ca`, `cert` and `key` are PEM.

## Implements

- `Clone`
- `Default`
- `Debug`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="ca"></a> `ca` | `Option<Vec<u8>>` | Signs the server's certificate. `None` ⇒ the system's roots. sqlx trusts the system's roots beside `ca`: a certificate one of them signed for the host is accepted too. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="cert"></a> `cert` | `Option<Vec<u8>>` | The client's certificate. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="key"></a> `key` | `Option<Vec<u8>>` | The private key of `cert`. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="reject_unauthorized"></a> `reject_unauthorized` | `Option<bool>` | Checks the server's certificate. `None` ⇒ `true`. `Some(false)` checks nothing. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |
| <a id="verify_identity"></a> `verify_identity` | `Option<bool>` | Checks that the certificate names the configured host. `None` ⇒ `true`. sqlx cannot hold a certificate to `ca` alone, so `Some(false)` with `ca` fails the pool: without the name check, a certificate the system's roots signed for any host would be accepted. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |

