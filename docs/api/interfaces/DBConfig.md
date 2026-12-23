[API](../README.md) / DBConfig

# Interface: DBConfig

Defined in: [types.ts:124](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L124)

Database connection configuration.
Used in `DBConfigOptions.config` and `DBConfigOptions.writerConfig`.

## Example

```typescript
const config: DBConfig = {
  driver: 'postgres',
  host: 'localhost',
  port: 5432,
  database: 'mydb',
  user: 'user',
  password: 'pass',
};
```

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="driver"></a> `driver?` | `'postgres' \| 'sqlite' \| 'mysql'` | Database driver: 'postgres' (default), 'sqlite', or 'mysql' | [types.ts:126](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L126) |
| <a id="host"></a> `host?` | `string` | Database host (for server-based DBs like PostgreSQL) | [types.ts:128](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L128) |
| <a id="port"></a> `port?` | `number` | Database port | [types.ts:130](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L130) |
| <a id="database"></a> `database` | `string` | Database name or file path (for SQLite) | [types.ts:132](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L132) |
| <a id="user"></a> `user?` | `string` | Username | [types.ts:134](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L134) |
| <a id="password"></a> `password?` | `string` | Password | [types.ts:136](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L136) |
| <a id="max"></a> `max?` | `number` | Maximum pool size | [types.ts:138](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L138) |
| <a id="timeout"></a> `timeout?` | `number` | Seconds allowed for getting a connection (default: 30). With PostgreSQL this also bounds the wait for a free connection when the pool is at `max`. | [types.ts:143](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L143) |
| <a id="idletimeoutmillis"></a> `idleTimeoutMillis?` | `number` | Milliseconds an unused pooled connection stays open before it is closed (PostgreSQL: 10000 by default; MySQL: it stays open unless this is given) | [types.ts:148](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L148) |
| <a id="querytimeout"></a> `queryTimeout?` | `number` | Query timeout in seconds | [types.ts:150](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L150) |
| <a id="keepalive"></a> `keepAlive?` | `boolean` | Enable TCP keepalive on connections (recommended for serverless/Lambda) | [types.ts:152](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L152) |
| <a id="keepaliveinitialdelaymillis"></a> `keepAliveInitialDelayMillis?` | `number` | Delay in milliseconds before first keepalive probe (default: 10000) | [types.ts:154](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L154) |
| <a id="preparedstatements"></a> `preparedStatements?` | `boolean` | Run a PostgreSQL statement that repeats as a prepared statement, which PostgreSQL parses once per connection. The model API does unless this is `false`; generated code does only when this is `true`. | [types.ts:159](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L159) |
| <a id="mysql2"></a> `mysql2?` | [`Mysql2ConnectionOptions`](../interfaces/Mysql2ConnectionOptions.md) | TLS and public key options of the `mysql2` driver (`driver: 'mysql'` only) | [types.ts:161](https://github.com/foo-ogawa/litedbmodel/blob/main/src/types.ts#L161) |

