[API](../README.md) / PostgresSSL

# Struct: PostgresSSL

Defined in: [postgres_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/postgres_options.go)

PostgresSSL is the TLS of a PostgreSQL connection. CA, Cert and Key are PEM;
a nil CA is the system's roots. The certificate and the host name it names are checked unless the field says
false.

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="ca"></a> `CA` | `[]byte` |  | [postgres_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/postgres_options.go) |
| <a id="cert"></a> `Cert` | `[]byte` |  | [postgres_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/postgres_options.go) |
| <a id="key"></a> `Key` | `[]byte` |  | [postgres_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/postgres_options.go) |
| <a id="rejectunauthorized"></a> `RejectUnauthorized` | `*bool` |  | [postgres_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/postgres_options.go) |
| <a id="verifyidentity"></a> `VerifyIdentity` | `*bool` |  | [postgres_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/postgres_options.go) |

