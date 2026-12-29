[API](../README.md) / DBConfig

# Struct: DBConfig

Defined in: [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go)

DBConfig is the database configuration of [DBModel.SetConfig] and [DBModel.CreateDBBase]. The fields
are those of the TypeScript DBConfig (Mysql is its mysql2), plus MinPool and SearchPath. Timeout and
QueryTimeout are in seconds. A field whose absence would change the result (Mysql settings on another
driver) makes SetConfig fail; a field the driver has no use for (a SearchPath on SQLite, ...) is ignored. Text goes in UTF-8.

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="driver"></a> `Driver` | `string` | Driver is "postgres" (the default), "mysql" or "sqlite". | [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go) |
| <a id="host"></a> `Host` | `string` | Host, Port, User and Password locate a server database; Database is its name, or the file of SQLite. | [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go) |
| <a id="port"></a> `Port` | `int` |  | [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go) |
| <a id="database"></a> `Database` | `string` |  | [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go) |
| <a id="user"></a> `User` | `string` |  | [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go) |
| <a id="password"></a> `Password` | `string` |  | [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go) |
| <a id="max"></a> `Max` | `*int` | Max is the maximum pool size (default 10). | [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go) |
| <a id="timeout"></a> `Timeout` | `*int` | Timeout is the seconds allowed for getting a connection, opening one or waiting for a free one (absent ⇒ 30, 0 ⇒ no limit). | [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go) |
| <a id="idletimeoutmillis"></a> `IdleTimeoutMillis` | `*int` | IdleTimeoutMillis is the milliseconds an unused connection stays open (default 10000). | [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go) |
| <a id="querytimeout"></a> `QueryTimeout` | `*int` | QueryTimeout is the seconds a statement may run. Unset or 0 ⇒ no time limit. On SQLite a read is interrupted up to its first row and fails between rows after it: a long scan between two rows is not stopped until the next row. | [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go) |
| <a id="keepalive"></a> `KeepAlive` | `*bool` | KeepAlive enables TCP keepalive; KeepAliveInitialDelayMillis is the delay before the first probe (default 10000). | [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go) |
| <a id="keepaliveinitialdelaymillis"></a> `KeepAliveInitialDelayMillis` | `*int` |  | [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go) |
| <a id="minpool"></a> `MinPool` | `*int` | MinPool is the minimum of connections kept warm. database/sql keeps no minimum: it is accepted for parity with the other languages and not applied. | [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go) |
| <a id="searchpath"></a> `SearchPath` | `string` | SearchPath is the PostgreSQL search_path (ignored by the other drivers). | [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go) |
| <a id="mysql"></a> `Mysql` | `*`[`MysqlOptions`](../classes/MysqlOptions.md) | Mysql holds the TLS and public key settings of a MySQL connection. On another driver it makes SetConfig fail: a TLS setting must not be dropped without notice. | [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go) |
| <a id="postgres"></a> `Postgres` | `*`[`PostgresOptions`](../classes/PostgresOptions.md) | Postgres holds the TLS settings of a PostgreSQL connection. On another driver, Postgres.SSL makes SetConfig fail. | [db_model.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/db_model.go) |

