[API](../README.md) / DBConfig

# Interface: DBConfig

Defined in: [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts)

Database connection configuration.
Passed to `DBModel.setConfig` / `DBModel.createDBBase`, and used as `DBConfigOptions.writerConfig`.

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="driver"></a> `driver?` | `'postgres' \| 'sqlite' \| 'mysql'` | Database driver: 'postgres' (default), 'sqlite', or 'mysql' | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="host"></a> `host?` | `string` | Database host (for server-based DBs like PostgreSQL) | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="port"></a> `port?` | `number` | Database port | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="database"></a> `database` | `string` | Database name or file path (for SQLite) | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="user"></a> `user?` | `string` | Username | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="password"></a> `password?` | `string` | Password | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="max"></a> `max?` | `number` | Maximum pool size | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="minpool"></a> `minPool?` | `number` | Minimum pooled connections kept open (PostgreSQL only; default: 0) | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="searchpath"></a> `searchPath?` | `string` | PostgreSQL `search_path` of every connection, sent when the connection is made (PostgreSQL only; other drivers ignore it) | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="timeout"></a> `timeout?` | `number` | Seconds allowed for getting a connection (default: 30). With PostgreSQL this also bounds the wait for a free connection when the pool is at `max`. | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="idletimeoutmillis"></a> `idleTimeoutMillis?` | `number` | Milliseconds an unused pooled connection stays open before it is closed (default: 10000). On a SQLite file, which has one connection, only when it is written: unused by a request and a transaction for that long, it is closed, and the next statement opens it again, without what was attached to it or set on it (`ATTACH`, `PRAGMA`, temporary tables). 0: it stays open. | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="querytimeout"></a> `queryTimeout?` | `number` | Query timeout in seconds. On SQLite it is not applied, and a warning says so: better-sqlite3 cannot stop a statement. | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="keepalive"></a> `keepAlive?` | `boolean` | Enable TCP keepalive on connections (recommended for serverless/Lambda) | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="keepaliveinitialdelaymillis"></a> `keepAliveInitialDelayMillis?` | `number` | Delay in milliseconds before first keepalive probe (default: 10000) | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="preparedstatements"></a> `preparedStatements?` | `boolean` | PostgreSQL: whether a statement that repeats is a prepared statement of the connection, which the server parses once. `false` where a pooler gives each transaction another connection.<br><br>**Default** `true` | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="mysql2"></a> `mysql2?` | [`Mysql2ConnectionOptions`](../interfaces/Mysql2ConnectionOptions.md) | TLS and public key options of the `mysql2` driver (`driver: 'mysql'`; on another driver the configuration fails) | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |
| <a id="postgres"></a> `postgres?` | [`PostgresConnectionOptions`](../interfaces/PostgresConnectionOptions.md) | TLS of a PostgreSQL connection (`driver: 'postgres'`; `postgres.ssl` on another driver fails the configuration) | [types.ts](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts) |


<!--@embedoc:api_examples name="DBConfig"-->
<!-- no example -->
<!--@embedoc:end-->
