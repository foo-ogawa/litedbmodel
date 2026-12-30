[API](../README.md) / SqlFailure

# Class: SqlFailure

Defined in: [SqlFailure.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/SqlFailure.php)

litedbmodel v2 SCP — Error Mapping (PHP port of src/scp/errors.ts, WS7d #33).

Maps a PDO driver error to an SCP [`SqlFailure`](../classes/SqlFailure.md): a structured Failure with a stable
`kind` and the bc Execution-Plan Policy Kind the runtime honors (fail / retry / continue).
The SQL handler returns `{error}` to bc's `runBehavior`; a `fail`-policy node re-throws through
`runPlan` (`OP_FAILED`), so the driver surfaces this structured failure at the boundary.

The mapping is closed and explicit (no silent catch-all that hides a driver error). The TS
reference keys off better-sqlite3's `SQLITE_*` string `code`; PDO SQLite exposes the SQLite
extended result code via `errorInfo[1]` (int) and an SQLSTATE class in `getCode()`. This port
derives the SAME `SQLITE_*` family from the PDO error so the message embeds it (surviving bc's
`OP_FAILED` wrap) and re-mapping at the boundary reproduces the same kind/policy/code.

## Extends

- `RuntimeException`

## Constructors

### constructor

```php
public function __construct(string $kind, string $policy, ?string $sqliteCode, string $message, ?Throwable $wrapped = null)
```

Defined in: [SqlFailure.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/SqlFailure.php)

A failed statement, with its failure kind and retry policy.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `kind` | `string` |  |
| `policy` | `string` |  |
| `sqliteCode` | `?string` |  |
| `message` | `string` |  |
| `wrapped?` | `?Throwable` | the ORIGINAL concrete driver error (a live {@see \PDOException}) **Default** `null` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="kind_constraint"></a> `KIND_CONSTRAINT` (static readonly) | `'constraint_violation'` |  | [SqlFailure.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/SqlFailure.php) |
| <a id="kind_foreign_key"></a> `KIND_FOREIGN_KEY` (static readonly) | `'foreign_key_violation'` |  | [SqlFailure.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/SqlFailure.php) |
| <a id="kind_retryable"></a> `KIND_RETRYABLE` (static readonly) | `'retryable'` |  | [SqlFailure.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/SqlFailure.php) |
| <a id="kind_driver"></a> `KIND_DRIVER` (static readonly) | `'driver_error'` |  | [SqlFailure.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/SqlFailure.php) |
| <a id="kind"></a> `kind` (readonly) | `string` |  | [SqlFailure.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/SqlFailure.php) |
| <a id="policy"></a> `policy` (readonly) | `string` |  | [SqlFailure.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/SqlFailure.php) |
| <a id="sqlitecode"></a> `sqliteCode` (readonly) | `?string` |  | [SqlFailure.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/SqlFailure.php) |
| <a id="wrapped"></a> `wrapped` (readonly) | `?Throwable` |  | [SqlFailure.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/SqlFailure.php) |

## Methods

### fromPdo()

```php
public static function fromPdo(PDOException $e): self
```

Defined in: [SqlFailure.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/SqlFailure.php)

Map a caught PDO error to a SqlFailure, by the number the database gave it
({@see \LiteDbModel\Runtime\errorNumber()}). A SQLite error: the `SQLITE_CONSTRAINT_*` family maps
to constraint / FK kinds (policy `fail` — a data conflict is not retryable); `SQLITE_BUSY` /
`SQLITE_LOCKED` map to `retryable` (policy `retry`); anything else maps to `driver_error` (policy
`fail`), with the message led by its code (errors.ts `mapSqliteError`). A PostgreSQL / MySQL error:
its number's kind ({@see \LiteDbModel\Runtime\failureOfNumber()}), else `driver_error`, with the
driver's message; the concrete {@see \PDOException} is retained as `$wrapped`, so its number is read
through the mapped failure.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `e` | `PDOException` |

#### Returns

`self`

***

### fromCode()

```php
public static function fromCode(string $code, string $message, ?Throwable $wrapped = null): self
```

Defined in: [SqlFailure.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/SqlFailure.php)

Build a SqlFailure from a resolved `SQLITE_*` code + message. Used both by `fromPdo`
and by the boundary re-map (errors.ts `mapSqliteError` code path) — the message embeds the
`[SQLITE_*]` tag so it survives being wrapped by bc's `runPlan` `OP_FAILED`.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `code` | `string` |  |
| `message` | `string` |  |
| `wrapped?` | `?Throwable` | **Default** `null` |

#### Returns

`self`

