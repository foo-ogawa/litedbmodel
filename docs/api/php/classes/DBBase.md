[API](../README.md) / DBBase

# Class: DBBase

Defined in: [DBBase.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/DBBase.php)

The entry points of one named database, returned by {@see DBModel::createDBBase()}: the same
{@see DBModel::transaction()}, {@see DBModel::execute()}, {@see DBModel::query()} and {@see DBModel::withWriter()}, on
this database. The name is the `connection` option it was created with; a statement
of a generated function names the same database.

## Constructors

### constructor

```php
public function __construct(string $connection)
```

Defined in: [DBBase.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/DBBase.php)

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `connection` | `string` |

## Methods

### connection()

```php
public function connection(): string
```

Defined in: [DBBase.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/DBBase.php)

The name this database is registered under.

#### Returns

`string`

***

### transaction()

```php
public function transaction(callable $fn, array $options = []): mixed
```

Defined in: [DBBase.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/DBBase.php)

Run `$fn` in one transaction on this database ({@see DBModel::transaction()}).

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `fn` | `callable` |  |
| `options?` | `array` | **Default** `[]` |

#### Returns

`mixed`

***

### inTransaction()

```php
public function inTransaction(): bool
```

Defined in: [DBBase.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/DBBase.php)

Is this code in a transaction of this database ({@see DBModel::inTransaction()})?

#### Returns

`bool`

***

### acquireConnection()

```php
public function acquireConnection(): AcquiredConnection
```

Defined in: [DBBase.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/DBBase.php)

Take the writer connection of this database ({@see DBModel::acquireConnection()}).

#### Returns

[`AcquiredConnection`](../classes/AcquiredConnection.md)

***

### getPdo()

```php
public function getPdo(): PDO
```

Defined in: [DBBase.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/DBBase.php)

The `\PDO` the reads of this database run on ({@see DBModel::getPdo()}).

#### Returns

`PDO`

***

### execute()

```php
public function execute(string $sql, array $params = []): RawResult
```

Defined in: [DBBase.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/DBBase.php)

Run a statement written by hand on this database ({@see DBModel::execute()}).

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sql` | `string` |  |
| `params?` | `array` | **Default** `[]` |

#### Returns

[`RawResult`](../classes/RawResult.md)

***

### query()

```php
public function query(string $sql, array $params = []): array
```

Defined in: [DBBase.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/DBBase.php)

The rows of {@see execute()}, run inside the `query` hooks.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `sql` | `string` |  |
| `params?` | `array` | **Default** `[]` |

#### Returns

`array`

***

### withWriter()

```php
public function withWriter(callable $fn): mixed
```

Defined in: [DBBase.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/DBBase.php)

Run `$fn` with the reads of this database on its writer ({@see DBModel::withWriter()}).

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `fn` | `callable` |

#### Returns

`mixed`

