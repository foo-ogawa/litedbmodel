[API](../README.md) / PostgresSslOptions

# Interface: PostgresSslOptions

Defined in: [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts)

The TLS of a PostgreSQL connection: the fields of `mysql2.ssl`. `ca`, `cert` and `key` are PEM.

## Extends

- `Pick<SecureContextOptions, 'ca' | 'cert' | 'key'>`

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="rejectunauthorized"></a> `rejectUnauthorized?` (readonly) | `boolean` | `false` checks neither the certificate nor the name.<br><br>**Default** `true` | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="verifyidentity"></a> `verifyIdentity?` (readonly) | `boolean` | Whether the certificate has to name the configured host, a name or an IP address.<br><br>**Default** `true` | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |


<!--@embedoc:api_examples name="PostgresSslOptions"-->
<!-- no example -->
<!--@embedoc:end-->
