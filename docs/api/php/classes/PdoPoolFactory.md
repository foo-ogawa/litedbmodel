[API](../README.md) / PdoPoolFactory

# Class: PdoPoolFactory

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

The reference {@see PoolFactory} for `\PDO` (PG / MySQL / SQLite). Constructs a `\PDO` from the
{@see ResolvedConnectionConfig} connection params, applying `keepAlive` → {@see PDO::ATTR_PERSISTENT}
(the PHP analogue of a warm pooled connection) and `connectTimeoutMillis` → {@see PDO::ATTR_TIMEOUT}
at construction, which is at the first use of the pool. Wraps it in a {@see PdoDriver} and a {@see PlainPdoPool}; the session knobs (queryTimeout/searchPath/charset) are set at construction.
PostgreSQL gets a {@see PgLivePdo} (a `\PDO` that takes `$N` placeholders); MySQL and SQLite get a plain `\PDO`.

Pool sizing (`minPool`/`maxPool`), `idleTimeoutMillis` + `keepAliveInitialDelayMillis` are N/A in PHP and are NOT read here
(documented; see the file docblock) — no in-process pool to cap, no per-probe keepalive delay.

A caller may inject a pre-built `\PDO` (e.g. a shared test connection over the docker port) via
{@see PdoPoolFactory::forExisting()} so the reader/writer pair can wrap the SAME live connection —
routing is then observable independently of a real replica split (as the TS recording pools do).

## Implements

- [`PoolFactory`](../interfaces/PoolFactory.md)

## Constructors

### constructor

```php
public function __construct(?callable $connect = null)
```

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

A factory of `\PDO` pools.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `connect?` | `?callable` | override the \PDO construction **Default** `null` |

## Methods

### forExisting()

```php
public static function forExisting(PDO $pdo): PdoPoolFactory
```

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

A factory that hands out an EXISTING `\PDO` for BOTH roles (single-pool over a shared connection).

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `pdo` | `PDO` |

#### Returns

`PdoPoolFactory`

***

### build()

```php
public function build(ResolvedConnectionConfig $config, string $role): array
```

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

The pool of `$role` with its closer. Its `\PDO` (the override given to the constructor, else one made from `$config`) is opened at the first use.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `config` | [`ResolvedConnectionConfig`](../classes/ResolvedConnectionConfig.md) |
| `role` | `string` |

#### Returns

`array`

***

### connectFromConfig()

```php
public static function connectFromConfig(ResolvedConnectionConfig $config): PDO
```

Defined in: [ConnectionRouting.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ConnectionRouting.php)

Construct a `\PDO` from the config's connection params, applying `keepAlive` →
{@see PDO::ATTR_PERSISTENT} and, for the server dialects, `connectTimeoutMillis` →
{@see PDO::ATTR_TIMEOUT} (whole seconds, rounded up) at construction. PG → {@see PgLivePdo}, MySQL and SQLite → a
plain `\PDO`. On SQLite `ATTR_TIMEOUT` is the busy-lock wait, not a connect bound: it is set from
`busyTimeoutMillis`, when that is given.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `config` | [`ResolvedConnectionConfig`](../classes/ResolvedConnectionConfig.md) |

#### Returns

`PDO`

