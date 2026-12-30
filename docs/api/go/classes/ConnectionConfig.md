[API](../README.md) / ConnectionConfig

# Struct: ConnectionConfig

Defined in: [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go)

ConnectionConfig is the per-connection database config (C3) — the knobs a pool is built with.
Mirrors the TS ConnectionConfig (connection-routing.ts): connection target + pool sizing +
per-statement/keepalive/session knobs. Every field has a documented default via
[resolveConnectionConfig]; the go field names + defaults mirror the TS contract. This is a DATA
contract — it describes how to BUILD a pool; the actual sql.Open / SetMaxOpenConns construction
lives in a [PoolFactory].

Go has no optional-field type, so sizing/keepalive/queryTimeout use a pointer for "unset vs. 0"
(a *int of nil ⇒ apply the default; &0 ⇒ an explicit 0). SearchPath/Charset use "" for unset
(an empty session knob emits nothing anyway, so "" and unset are indistinguishable — matching the
TS `undefined` behavior).

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="driver"></a> `Driver` | `string` | Driver dialect for this connection. Default "postgres". | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="host"></a> `Host` | `string` | Host / Port / Database / User / Password — connection target (server-based dialects; Database is the file path for sqlite). "" / 0 ⇒ omitted (the driver DSN default). | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="port"></a> `Port` | `int` |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="database"></a> `Database` | `string` |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="user"></a> `User` | `string` |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="password"></a> `Password` | `string` |  | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="querytimeout"></a> `QueryTimeout` | `*int` | QueryTimeout is the per-statement timeout in MILLISECONDS, given to each connection when it is made as a statement_timeout (PG) / max_execution_time (MySQL) so a runaway query is aborted by the SERVER. nil / 0 ⇒ no statement timeout (the engine default). Default 0. | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="keepalive"></a> `KeepAlive` | `*bool` | KeepAlive enables TCP keepalive on the pooled connections' sockets (the drivers' dialer). nil / false ⇒ the dialer opens the sockets without keepalive; go-sql-driver/mysql then switches SO_KEEPALIVE on for every TCP connection it opens (at the OS's default probe timing), so a MySQL socket carries keepalive either way. Default false. | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="keepaliveinitialdelaymillis"></a> `KeepAliveInitialDelayMillis` | `*int` | KeepAliveInitialDelayMillis is the ms of idleness before the first keepalive probe (the dialer's net.Dialer.KeepAlive). nil ⇒ 10000 (when KeepAlive). Default 10000. | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="minpool"></a> `MinPool` | `*int` | MinPool is the minimum pooled connections kept warm. database/sql has no idle FLOOR (its idle knob, SetMaxIdleConns, is a ceiling on retained idle connections, and nothing pre-opens or keeps connections below a minimum), so go accepts MinPool for cross-lang parity and does not apply it — as the TS mysql2 factory and the rust deadpool-postgres factory do not. nil / 0 ⇒ 0. Default 0. | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="maxpool"></a> `MaxPool` | `*int` | MaxPool is the maximum pooled connections (SetMaxOpenConns — the SOLE cap source — and the ceiling on retained idle connections, SetMaxIdleConns). nil ⇒ 10. Default 10. | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="connecttimeoutmillis"></a> `ConnectTimeoutMillis` | `*int` | ConnectTimeoutMillis is the upper bound in MILLISECONDS on getting a connection: opening a new one (pgx ConnectTimeout / go-sql-driver `timeout` for the dial, plus the acquire context for the whole connect) and waiting for a free one when the pool is at MaxPool (the acquire context — database/sql waits on it). 0 ⇒ no limit. nil ⇒ 30000. Default 30000. | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="idletimeoutmillis"></a> `IdleTimeoutMillis` | `*int` | IdleTimeoutMillis is the MILLISECONDS an unused pooled connection stays open before it is closed (SetConnMaxIdleTime). nil ⇒ 10000. Default 10000. | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="searchpath"></a> `SearchPath` | `string` | SearchPath is the PG search_path, given to each pooled connection when it is made (schema routing). "" ⇒ unset. | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="charset"></a> `Charset` | `string` | Charset is the MySQL connection character set (sent when the connection is made). On PostgreSQL only UTF8 is accepted. "" ⇒ unset. | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="mysql"></a> `Mysql` | `*`[`MysqlOptions`](../classes/MysqlOptions.md) | Mysql holds the TLS and public key settings of a MySQL connection. On another driver it makes BuildRoutingConfig fail. | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |
| <a id="postgres"></a> `Postgres` | `*`[`PostgresOptions`](../classes/PostgresOptions.md) | Postgres holds the TLS settings of a PostgreSQL connection. On another driver, Postgres.SSL makes BuildRoutingConfig fail. | [connection_routing.go](https://github.com/foo-ogawa/litedbmodel/blob/main/go/litedbmodel_runtime/connection_routing.go) |

