[API](../README.md) / ConnectionConfig

# Class: ConnectionConfig

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

Per-connection database config (C3) — the knobs a pool is built with. Mirrors the TS
{@see ConnectionConfig} field names + defaults EXACTLY (the cross-lang DATA contract). Every field
is optional with a documented default. See the file docblock for which knobs are REAL in PHP and
which are documented-N/A (`minPool`/`maxPool` = N/A; `keepAliveInitialDelayMillis` = N/A).

## Constructors

### constructor

```php
public function __construct(string $driver = 'postgres', ?string $host = null, ?int $port = null, ?string $database = null, ?string $user = null, ?string $password = null, int $queryTimeout = 0, bool $keepAlive = false, int $keepAliveInitialDelayMillis = 10000, int $minPool = 0, int $maxPool = 10, int $connectTimeoutMillis = 30000, int $idleTimeoutMillis = 10000, ?string $searchPath = null, ?string $charset = null, ?MysqlOptions $mysql = null, ?PostgresOptions $postgres = null, ?int $busyTimeoutMillis = null)
```

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

The settings of one connection; a field left out takes its default.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `driver?` | `string` | Driver dialect for this connection. @default 'postgres' **Default** `'postgres'` |
| `host?` | `?string` | DB host (server-based dialects). **Default** `null` |
| `port?` | `?int` | DB port. **Default** `null` |
| `database?` | `?string` | DB name (or file path for sqlite). **Default** `null` |
| `user?` | `?string` | Username. **Default** `null` |
| `password?` | `?string` | Password. **Default** `null` |
| `queryTimeout?` | `int` | Per-statement timeout in MILLISECONDS (server-side statement_timeout / **Default** `0` |
| `keepAlive?` | `bool` | Keep the connection warm (PHP: {@see PDO::ATTR_PERSISTENT}). @default false **Default** `false` |
| `keepAliveInitialDelayMillis?` | `int` | N/A in PHP (no per-probe TCP keepalive delay in \PDO). **Default** `10000` |
| `minPool?` | `int` | N/A in PHP (no in-process connection pool). Accepted for parity; INERT. @default 0 **Default** `0` |
| `maxPool?` | `int` | N/A in PHP (no in-process connection pool). Accepted for parity; INERT. @default 10 **Default** `10` |
| `connectTimeoutMillis?` | `int` | Upper bound in MILLISECONDS on opening a connection, applied as **Default** `30000` |
| `idleTimeoutMillis?` | `int` | N/A in PHP (no pool holding idle connections; see the file docblock). **Default** `10000` |
| `searchPath?` | `?string` | PG `search_path`, set when the connection is made (schema routing). **Default** `null` |
| `charset?` | `?string` | MySQL connection charset / PG client_encoding, set when the connection is made. **Default** `null` |
| `mysql?` | `?`[`MysqlOptions`](../classes/MysqlOptions.md) | TLS and public key settings of a MySQL connection; on another driver, the **Default** `null` |
| `postgres?` | `?`[`PostgresOptions`](../classes/PostgresOptions.md) | TLS settings of a PostgreSQL connection; on another driver, `ssl` in them **Default** `null` |
| `busyTimeoutMillis?` | `?int` | SQLite: how long a statement waits on a locked database, applied as **Default** `null` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="driver"></a> `driver` (readonly) | `string` |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |
| <a id="host"></a> `host` (readonly) | `?string` |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |
| <a id="port"></a> `port` (readonly) | `?int` |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |
| <a id="database"></a> `database` (readonly) | `?string` |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |
| <a id="user"></a> `user` (readonly) | `?string` |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |
| <a id="password"></a> `password` (readonly) | `?string` |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |
| <a id="querytimeout"></a> `queryTimeout` (readonly) | `int` |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |
| <a id="keepalive"></a> `keepAlive` (readonly) | `bool` |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |
| <a id="keepaliveinitialdelaymillis"></a> `keepAliveInitialDelayMillis` (readonly) | `int` |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |
| <a id="minpool"></a> `minPool` (readonly) | `int` |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |
| <a id="maxpool"></a> `maxPool` (readonly) | `int` |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |
| <a id="connecttimeoutmillis"></a> `connectTimeoutMillis` (readonly) | `int` |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |
| <a id="idletimeoutmillis"></a> `idleTimeoutMillis` (readonly) | `int` |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |
| <a id="searchpath"></a> `searchPath` (readonly) | `?string` |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |
| <a id="charset"></a> `charset` (readonly) | `?string` |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |
| <a id="mysql"></a> `mysql` (readonly) | `?`[`MysqlOptions`](../classes/MysqlOptions.md) |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |
| <a id="postgres"></a> `postgres` (readonly) | `?`[`PostgresOptions`](../classes/PostgresOptions.md) |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |
| <a id="busytimeoutmillis"></a> `busyTimeoutMillis` (readonly) | `?int` |  | [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php) |

