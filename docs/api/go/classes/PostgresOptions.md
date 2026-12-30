[API](../README.md) / PostgresOptions

# Struct: PostgresOptions

Defined in: [postgres_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/postgres_options.go)

PostgresOptions are the PostgreSQL-only settings of a [ConnectionConfig].

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="ssl"></a> `SSL` | `*`[`PostgresSSL`](../classes/PostgresSSL.md) | SSL connects over TLS only, whatever PGSSLMODE says; a server without TLS fails the connection. nil ⇒ PGSSLMODE and the other libpq environment variables decide. | [postgres_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/postgres_options.go) |

