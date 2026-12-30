[API](../README.md) / ResolvedConnectionConfig

# Class: ResolvedConnectionConfig

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

The resolved (defaults-applied) config the pool builder consumes — the PHP analogue of the TS
{@see ResolvedConnectionConfig}. In PHP {@see ConnectionConfig} already carries non-null defaults on
every knob, so {@see resolveConnectionConfig()} is (nearly) the identity — it exists so the ports'
public surface matches (a `resolve` step + a resolved type) and to make the "defaults applied"
boundary explicit.

## Constructors

### constructor

```php
public function __construct(string $driver, ?string $host, ?int $port, ?string $database, ?string $user, ?string $password, int $queryTimeout, bool $keepAlive, int $keepAliveInitialDelayMillis, int $minPool, int $maxPool, int $connectTimeoutMillis, int $idleTimeoutMillis, ?string $searchPath, ?string $charset, ?MysqlOptions $mysql, ?PostgresOptions $postgres = null, ?int $busyTimeoutMillis = null)
```

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

The settings a pool is built from, with every field set.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `driver` | `string` |  |
| `host` | `?string` |  |
| `port` | `?int` |  |
| `database` | `?string` |  |
| `user` | `?string` |  |
| `password` | `?string` |  |
| `queryTimeout` | `int` |  |
| `keepAlive` | `bool` |  |
| `keepAliveInitialDelayMillis` | `int` |  |
| `minPool` | `int` |  |
| `maxPool` | `int` |  |
| `connectTimeoutMillis` | `int` |  |
| `idleTimeoutMillis` | `int` |  |
| `searchPath` | `?string` |  |
| `charset` | `?string` |  |
| `mysql` | `?`[`MysqlOptions`](../classes/MysqlOptions.md) |  |
| `postgres?` | `?`[`PostgresOptions`](../classes/PostgresOptions.md) | **Default** `null` |
| `busyTimeoutMillis?` | `?int` | **Default** `null` |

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

