[API](../README.md) / PostgresConnectionOptions

# Interface: PostgresConnectionOptions

Defined in: [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts)

The settings of a PostgreSQL connection that only PostgreSQL has.

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="ssl"></a> `ssl?` (readonly) | [`PostgresSslOptions`](../interfaces/PostgresSslOptions.md) | Connect over TLS only, whatever `PGSSLMODE` says; a server without TLS fails the connection. Without it `pg` reads `PGSSLMODE`. Without `ca` the certificate is checked against the certificate authorities of Node.js. | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |


<!--@embedoc:api_examples name="PostgresConnectionOptions"-->
<!-- no example -->
<!--@embedoc:end-->
