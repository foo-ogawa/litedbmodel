[API](../README.md) / MysqlSSL

# Struct: MysqlSSL

Defined in: [mysql_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/mysql_options.go)

MysqlSSL is the TLS of a MySQL connection. CA, Cert and Key are PEM.

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="ca"></a> `CA` | `[]byte` | CA signs the server's certificate. nil ⇒ the system's roots. | [mysql_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/mysql_options.go) |
| <a id="cert"></a> `Cert` | `[]byte` | Cert and Key are the client's certificate and its private key. | [mysql_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/mysql_options.go) |
| <a id="key"></a> `Key` | `[]byte` |  | [mysql_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/mysql_options.go) |
| <a id="rejectunauthorized"></a> `RejectUnauthorized` | `*bool` | RejectUnauthorized checks the server's certificate. nil ⇒ true. false checks nothing. | [mysql_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/mysql_options.go) |
| <a id="verifyidentity"></a> `VerifyIdentity` | `*bool` | VerifyIdentity checks that the certificate names the configured host. nil ⇒ true. | [mysql_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/mysql_options.go) |

