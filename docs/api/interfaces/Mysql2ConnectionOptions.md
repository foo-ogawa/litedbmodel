[API](../README.md) / Mysql2ConnectionOptions

# Interface: Mysql2ConnectionOptions

Defined in: [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts)

Connection security options of the `mysql2` driver, passed to `mysql2` as they are. An option that is
not set keeps the `mysql2` default. See the `mysql2` documentation for their meaning.

MySQL 8 authenticates with `caching_sha2_password` by default. Over a connection without TLS, `mysql2`
3.26.0 and later rejects it unless `serverPublicKey` or `allowPublicKeyRetrieval` is set.

To use `verifyIdentity`, write the host as a name: `mysql2` does not check an IP address against the certificate.

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="ssl"></a> `ssl?` (readonly) | `string \| (Pick<SecureContextOptions, Mysql2SecureContextOption> & { rejectUnauthorized?: boolean; verifyIdentity?: boolean })` | TLS options, or the name of a `mysql2` SSL profile. Prefer TLS over the two options below. | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="serverpublickey"></a> `serverPublicKey?` (readonly) | `string \| Buffer` | The server's trusted RSA public key (PEM), used to encrypt the password without TLS. Effective with `mysql2` 3.26.0 or later: 3.25.x ignores it with a warning and requests the key from the server, so the key is NOT pinned there. | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="allowpublickeyretrieval"></a> `allowPublicKeyRetrieval?` (readonly) | `boolean` | Allow requesting the server's RSA public key without TLS. The key cannot be verified: anyone on the network path can substitute their own and recover the password. Effective with `mysql2` 3.26.0 or later: 3.25.x ignores it with a warning and always requests the key. | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |


<!--@embedoc:api_examples name="Mysql2ConnectionOptions"-->
<!-- no example -->
<!--@embedoc:end-->
