[API](../README.md) / rollbackWith

# Function: rollbackWith()

```php
function rollbackWith($value): TxDecision
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

The (non-error) ROLLBACK decision (the tx's owned connection rolls back, then `$value` returns — a
legitimate gate short-circuit).

## Parameters

| Parameter | Type |
| ------ | ------ |
| `value` | `mixed` |

## Returns

[`TxDecision`](../classes/TxDecision.md)

