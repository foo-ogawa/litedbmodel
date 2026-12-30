[API](../README.md) / RunInfo

# Class: RunInfo

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

The summary of a non-returning write: affected-row count + last insert id (mirrors better-sqlite3).

## Constructors

### constructor

```php
public function __construct(int $changes, string|int $lastInsertRowid)
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

`$changes` rows were written; `$lastInsertRowid` is the id of the last inserted row.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `changes` | `int` |
| `lastInsertRowid` | `string\|int` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="changes"></a> `changes` (readonly) | `int` |  | [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php) |
| <a id="lastinsertrowid"></a> `lastInsertRowid` (readonly) | `string\|int` |  | [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php) |

## Methods

### of()

```php
public static function of(PDO $pdo, PDOStatement $stmt): self
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

The summary of the write `$stmt` just ran on `$pdo`. PostgreSQL has no last insert id: PDO reads it with
`lastval()`, which raises for a write that touched no sequence, and the raise aborts the transaction
(25P02 on the next statement). It reports 0 there, as the other languages do.

#### Parameters

| Parameter | Type |
| ------ | ------ |
| `pdo` | `PDO` |
| `stmt` | `PDOStatement` |

#### Returns

`self`

