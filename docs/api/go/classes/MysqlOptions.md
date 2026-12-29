[API](../README.md) / MysqlOptions

# Struct: MysqlOptions

Defined in: [mysql_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/mysql_options.go)

MysqlOptions are the MySQL-only settings of a [ConnectionConfig].

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="ssl"></a> `SSL` | `*`[`MysqlSSL`](../classes/MysqlSSL.md) | SSL connects over TLS; a server without TLS fails the connection. nil ⇒ no TLS. | [mysql_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/mysql_options.go) |
| <a id="serverpublickey"></a> `ServerPublicKey` | `[]byte` | ServerPublicKey is the server's trusted RSA public key (PEM), which encrypts the password of a connection without TLS. nil ⇒ the driver asks the server for its key, which it cannot verify. | [mysql_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/mysql_options.go) |
| <a id="allowpublickeyretrieval"></a> `AllowPublicKeyRetrieval` | `*bool` | AllowPublicKeyRetrieval lets the driver ask the server for that key. go-sql-driver does so whenever it needs the key and cannot be told not to: nil and true are that, and false fails the pool unless SSL or ServerPublicKey keeps the driver from asking. | [mysql_options.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/mysql_options.go) |

