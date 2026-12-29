[API](../README.md) / PostgresOptions

# Struct: PostgresOptions

Defined in: [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs)

The PostgreSQL-only connection settings (the TypeScript `DBConfig.postgres`).

## Implements

- `Debug`
- `Clone`
- `Default`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="ssl"></a> `ssl` | `Option<`[`PostgresSsl`](../classes/PostgresSsl.md)`>` | Connect over TLS only; a server without TLS fails the connection. `None` ⇒ no TLS. | [src/connection_routing.rs](https://github.com/foo-ogawa/litedbmodel/blob/main/rust/litedbmodel_runtime/src/connection_routing.rs) |

