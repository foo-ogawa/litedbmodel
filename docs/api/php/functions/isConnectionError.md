[API](../README.md) / isConnectionError

# Function: isConnectionError()

```php
function isConnectionError(Throwable $error): bool
```

Defined in: [TxOptions.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/TxOptions.php)

Is `$error` a broken/stale connection (retryable via reconnect)? A failure the database gave a number
({@see errorNumber()}) is decided by the number; one without a number by a message heuristic matching
`src/connection-errors.ts` (`isConnectionError`) plus the PDO_pgsql / PDO_mysql connection-closed
phrasings. A dropped/reset/refused connection reconnects on the next attempt (a fresh connection).
Mirrors rust/go/py `is_connection_error`.

## Parameters

| Parameter | Type |
| ------ | ------ |
| `error` | `Throwable` |

## Returns

`bool`

