[API](../README.md) / TransactionOptions

# Class: TransactionOptions

Defined in: [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php)

Options for a transaction (the Phase B contract; mirrors v1 `TransactionOptions` plus the new
`isolation`, and the TS/rust/go/py `TransactionOptions`). Every field is optional with a stable
default; the field names + defaults match the other ports EXACTLY (retryOnError=true, retryLimit=3,
retryDurationMs=200, rollbackOnly=false, isolation=null). NB this DIFFERS from the v1 defaults
(retry OFF, 100 ms) — the v2 Phase B contract (`tx-options.ts`) is the SSoT the 5 ports mirror,
and it defaults retry ON with a 200 ms base.

## Constructors

### constructor

```php
public function __construct(?IsolationLevel $isolation = null, bool $retryOnError = true, int $retryLimit = 3, int $retryDurationMs = 200, bool $rollbackOnly = false, AcquiredConnection|PDO|null $connection = null)
```

Defined in: [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php)

The options of one transaction; each field has a default.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `isolation?` | `?`[`IsolationLevel`](../README.md#isolationlevel) | **Default** `null` |
| `retryOnError?` | `bool` | **Default** `true` |
| `retryLimit?` | `int` | **Default** `3` |
| `retryDurationMs?` | `int` | **Default** `200` |
| `rollbackOnly?` | `bool` | **Default** `false` |
| `connection?` | [`AcquiredConnection`](../classes/AcquiredConnection.md)`\|PDO\|null` | **Default** `null` |

## Properties

| Property | Type | Description | Defined in |
| ------ | ------ | ------ | ------ |
| <a id="isolation"></a> `isolation` (readonly) | `?`[`IsolationLevel`](../README.md#isolationlevel) | Per-transaction isolation level. Issued via {@see isolationPrelude()} on the tx-owned connection (PG: post-BEGIN SET; MySQL: a preceding SET). `null` ⇒ the engine default. SQLite has no per-tx level ⇒ passing this on SQLite is an error. | [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php) |
| <a id="retryonerror"></a> `retryOnError` (readonly) | `bool` | Retry the whole tx on a retryable error (deadlock / serialization / connection). Default true. | [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php) |
| <a id="retrylimit"></a> `retryLimit` (readonly) | `int` | Max attempts before giving up (the FIRST try counts as attempt 1). Default 3. | [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php) |
| <a id="retrydurationms"></a> `retryDurationMs` (readonly) | `int` | Backoff base in ms; attempt k waits `retryDurationMs * 2^(k-1)` (exponential). Default 200. | [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php) |
| <a id="rollbackonly"></a> `rollbackOnly` (readonly) | `bool` | ROLLBACK instead of COMMIT at the end of a SUCCESSFUL body (dry-run / preview): the body runs and its result is returned, but NO change is committed. A body error still ROLLBACKs + re-raises as usual. Default false. | [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php) |
| <a id="connection"></a> `connection` (readonly) | [`AcquiredConnection`](../classes/AcquiredConnection.md)`\|PDO\|null` | The connection the transaction runs on, instead of taking one: that of {@see DBModel::acquireConnection()}, or a `\PDO` the application opened (a MySQL one with {@see LiveDb::mysqlFoundRows()}). The transaction does not release it. A connection error on it is not retried, and a deadlock is retried on the same connection. Inside a transaction it is the connection of that transaction, or a failure. | [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php) |

