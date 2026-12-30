[API](../README.md) / commit

# Function: commit()

```php
function commit($value): TxDecision
```

Defined in: [ExecutionContext.php](https://github.com/foo-ogawa/litedbmodel/blob/main/php/src/ExecutionContext.php)

The COMMIT decision (the tx's owned connection commits, then `$value` returns).

## Parameters

| Parameter | Type |
| ------ | ------ |
| `value` | `mixed` |

## Returns

[`TxDecision`](../classes/TxDecision.md)

