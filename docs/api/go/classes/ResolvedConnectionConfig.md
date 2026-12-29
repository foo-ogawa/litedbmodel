[API](../README.md) / ResolvedConnectionConfig

# Struct: ResolvedConnectionConfig

Defined in: [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go)

ResolvedConnectionConfig is the defaults-applied config the pool builder consumes — no unset holes
on the knobs (mirrors the TS ResolvedConnectionConfig). SearchPath/Charset keep "" for unset (an
empty knob sends nothing).

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="driver"></a> `Driver` | `string` |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="host"></a> `Host` | `string` |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="port"></a> `Port` | `int` |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="database"></a> `Database` | `string` |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="user"></a> `User` | `string` |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="password"></a> `Password` | `string` |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="querytimeout"></a> `QueryTimeout` | `int` |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="keepalive"></a> `KeepAlive` | `bool` |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="keepaliveinitialdelaymillis"></a> `KeepAliveInitialDelayMillis` | `int` |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="minpool"></a> `MinPool` | `int` |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="maxpool"></a> `MaxPool` | `int` |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="connecttimeoutmillis"></a> `ConnectTimeoutMillis` | `int` |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="idletimeoutmillis"></a> `IdleTimeoutMillis` | `int` |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="searchpath"></a> `SearchPath` | `string` |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="charset"></a> `Charset` | `string` |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="mysql"></a> `Mysql` | `*`[`MysqlOptions`](../classes/MysqlOptions.md) |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="postgres"></a> `Postgres` | `*`[`PostgresOptions`](../classes/PostgresOptions.md) |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |

