[API](../README.md) / DBModel

# Class: DBModel

Defined in: [DBModel.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/DBModel.php)

The application's entry points to litedbmodel, with the TypeScript `DBModel` names:

  - {@see setConfig()} — once at startup: the database (and the optional writer) the generated functions
    run against. It applies to the whole process; a second call replaces it. The dialect comes from the
    `driver`.
  - {@see createDBBase()} — another named database ({@see DBBase}).
  - {@see transaction()} — run `$fn` in one transaction.
  - {@see withWriter()} — run `$fn` with its reads on the writer.

A generated function (`$repo::findByEmail(...)`) needs nothing else: when it is not called inside
{@see Leaves::withTransport()}, it runs on the {@see setConfig()} configuration. A `cli` command wraps
its work in {@see Middleware::run()}.

Responsibility: turn the TypeScript-shaped configuration into the routing setup ({@see \LiteDbModel\Runtime\setConfig()},
{@see routingContext()}) and call {@see routedTransaction()} / {@see withWriter()} on it. Non-responsibility:
connections, request scopes and transactions are the existing runtime's ({@see ConnectionScope},
{@see routedTransaction()}); this class holds none of them.

## Methods

### setConfig()

```php
public static function setConfig(array $config, array $options = []): void
```

Defined in: [DBModel.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/DBModel.php)

Configure the database. A connection is opened at its first use: what only connecting tells (an unreachable
host, a wrong password) fails there, not here. `$config` keys (the TypeScript `DBConfig`): `driver` ('postgres' default |
'mysql' | 'sqlite'), `host`, `port`, `database`, `user`, `password`, `timeout` (seconds; the wait for a
connection; on SQLite, how long a statement waits on a locked database — unset, PDO's 60 s),
`queryTimeout` (seconds; PostgreSQL and MySQL), `keepAlive`, `searchPath` (PostgreSQL),
`mysql` (the {@see MysqlOptions} parameters, with `ssl` as the
{@see MysqlSsl} ones; MySQL), `postgres` (the {@see PostgresOptions} parameters, with `ssl` as the
{@see PostgresSsl} ones; PostgreSQL). `max`, `minPool`, `maxPool`, `idleTimeoutMillis` and
`keepAliveInitialDelayMillis` are accepted and have no effect: a PHP process holds one `\PDO` per
connection and no pool.
`$options` keys (the TypeScript `DBConfigOptions`): `writerConfig` (a `$config` array for the writer; what it
leaves out is `$config`'s),
`logger` (a {@see LogReceiver}: an object with the PSR-3 methods `debug`, `info`, `warning`
and `error`; it receives each SQL statement at debug level and a failed statement at error level). The hard
limits are fixed by the declaration at generation time, not configured
here. A key that is not listed is ignored, except `mysql2`, the TypeScript name of `mysql`, which fails. `mysql`
or `postgres.ssl` on another driver, and a `writerConfig` of another driver than `$config`'s, fail before a connection opens.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `config` | `array` |  |
| `options?` | `array` | **Default** `[]` |

#### Returns

`void`

***

### createDBBase()

```php
public static function createDBBase(array $config, array $options): DBBase
```

Defined in: [DBModel.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/DBModel.php)

Another named database next to the one {@see setConfig()} made: `$options['connection']` is its name
(the `connection` a generated function's statements carry). `$config` and `$options` are
{@see setConfig()}'s, except `logger` (the one logger is set by {@see setConfig()}). A name registered
twice is replaced. The database stays when {@see setConfig()} is called again. {@see setConfig()} comes first.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `config` | `array` |
| `options` | `array` |

#### Returns

[`DBBase`](../classes/DBBase.md)

***

### closeAllPools()

```php
public static function closeAllPools(): void
```

Defined in: [DBModel.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/DBModel.php)

Close the connections of every database of {@see setConfig()} and {@see createDBBase()} and forget the
configuration: a statement after it fails as before {@see setConfig()}, until setConfig() configures
again. The logger stays until the next setConfig(). A persistent connection (`keepAlive`) is PHP's: it
stays open until the process ends.

#### Returns

`void`

***

### configured()

```php
public static function configured(): ?array
```

Defined in: [DBModel.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/DBModel.php)

The configured context and dialect, for {@see Leaves} when it is not inside
{@see Leaves::withTransport()}; null before {@see setConfig()}.

#### Returns

`?array`

|null

***

### transaction()

```php
public static function transaction(callable $fn, array $options = [], ?string $db = null): mixed
```

Defined in: [DBModel.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/DBModel.php)

Run `$fn` in one transaction and return its value. `$options` are the named arguments of
{@see TransactionOptions}: `isolation` (an {@see IsolationLevel}), `retryOnError`, `retryLimit`,
`retryDurationMs`, `rollbackOnly`; a name it does not have fails. `$db` names the connection the
transaction opens on (`null` ⇒ the default).

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `fn` | `callable` |  |
| `options?` | `array` | **Default** `[]` |
| `db?` | `?string` | **Default** `null` |

#### Returns

`mixed`

***

### acquireConnection()

```php
public static function acquireConnection(?string $db = null): AcquiredConnection
```

Defined in: [DBModel.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/DBModel.php)

Take the writer connection of the default database (`$db`: of the one it names) for the request scope, so that
connections are taken in the order of the calls. Give it to {@see transaction()} as the option `connection`, and end its
use with {@see AcquiredConnection::release()}.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `db?` | `?string` | **Default** `null` |

#### Returns

[`AcquiredConnection`](../classes/AcquiredConnection.md)

***

### getPdo()

```php
public static function getPdo(?string $db = null): PDO
```

Defined in: [DBModel.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/DBModel.php)

The `\PDO` the reads of the default database (`$db`: of the one it names) run on, which its writes share unless a writer
is configured.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `db?` | `?string` | **Default** `null` |

#### Returns

`PDO`

***

### execute()

```php
public static function execute(string $sql, array $params = [], ?string $db = null): RawResult
```

Defined in: [DBModel.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/DBModel.php)

Run a statement written by hand on the connection named `$db` (`null` ⇒ the default), and return its rows and its row
count. Its values are written `?`, or `$1` on PostgreSQL. In a transaction it is part of it; outside one it runs as
well, a write too. A statement that may write goes to the writer.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sql` | `string` |  |
| `params?` | `array` | **Default** `[]` |
| `db?` | `?string` | **Default** `null` |

#### Returns

[`RawResult`](../classes/RawResult.md)

***

### query()

```php
public static function query(string $sql, array $params = [], ?string $db = null): array
```

Defined in: [DBModel.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/DBModel.php)

The rows of {@see execute()}, run inside the `query` hooks.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sql` | `string` |  |
| `params?` | `array` | **Default** `[]` |
| `db?` | `?string` | **Default** `null` |

#### Returns

`array`

***

### inTransaction()

```php
public static function inTransaction(?string $db = null): bool
```

Defined in: [DBModel.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/DBModel.php)

Is this code in a {@see transaction()} of the database `$db` names (`null` ⇒ the default)? A transaction the application
began on its `\PDO` does not count, nor does one of another database. It never fails: outside a request, and before
{@see setConfig()}, it is `false`.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `db?` | `?string` | **Default** `null` |

#### Returns

`bool`

***

### withWriter()

```php
public static function withWriter(callable $fn): mixed
```

Defined in: [DBModel.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/DBModel.php)

Run `$fn` with the reads of the default database on its writer.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `fn` | `callable` |

#### Returns

`mixed`

